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
import { useOpenAsk } from '../lib/useOpenAsk.js'
import Ask from './Ask.jsx'

// `side`: a window with the menu at the side. `room`: one with room for the pane too.
let side, room
let clock
beforeEach(() => {
  side = true
  room = true
  window.matchMedia = query => ({
    matches: query.includes('1100px') ? room : side, media: query, addEventListener: () => {}, removeEventListener: () => {},
  })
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
const block = (id, at_once = false) => ({ kind: 'change', id, at_once })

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
const pane = () => screen.queryByRole('complementary', { name: 'Change to review' })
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
  it('opens in the pane, with one prompt on the screen and no card', async () => {
    const server = chatServer()
    await app()
    await asked(server)
    expect(await within(pane()).findByText('Put 2 transactions in Home')).toBeInTheDocument()
    expect(within(log()).getByText('Nothing changes until you approve.')).toBeInTheDocument()
    expect(within(log()).getByRole('button', { name: /Review the change/ })).toHaveAttribute('aria-expanded', 'true')
    expect(prompts()).toHaveLength(1)
    expect(card()).toBeNull()
    expect(within(pane()).getByText('Untick anything you want to leave as it is.')).toBeInTheDocument()

    await userEvent.click(within(pane()).getByRole('button', { name: 'Close' }))
    expect(pane()).toBeNull()
    expect(card()).toBeNull()
    await userEvent.click(within(log()).getByRole('button', { name: /Review the change/ }))
    expect(pane()).not.toBeNull()

    await userEvent.click(screen.getByRole('link', { name: 'Go to the month' }))
    expect(card()).not.toBeNull()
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
    expect(posts(server)[1]).toEqual({ after: 'ch1' })
    await server.turns[1].done({ id: 'a2', text: 'One is in Home now.' })
    expect(within(log()).getByText('One is in Home now.')).toBeInTheDocument()
    expect(within(log()).getAllByText('Move both to Home')).toHaveLength(1)
    expect(within(pane()).getByRole('status')).toHaveTextContent('Done.')
    expect(within(pane()).getByRole('button', { name: 'Undo' })).toBeInTheDocument()
  })

  it('sends nothing after Decline', async () => {
    const server = chatServer()
    await app()
    await asked(server)
    later()
    await userEvent.click(await screen.findByRole('button', { name: 'Decline' }))
    expect(await within(pane()).findByText('Declined. Nothing was changed.')).toBeInTheDocument()
    expect(posts(server)).toHaveLength(1)
    expect(within(log()).getByRole('button', { name: /See the change/ })).toBeInTheDocument()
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
    expect(posts(server)[1]).toEqual({ text: 'Only the internet one' })
  })

  it('stands in the conversation where there is no room for the pane, and in the panel', async () => {
    room = false
    const server = chatServer()
    await app()
    await asked(server)
    expect(pane()).toBeNull()
    expect(await within(log()).findByRole('list', { name: 'What changes' })).toBeInTheDocument()
    expect(prompts()).toHaveLength(1)
    expect(card()).toBeNull()
    await userEvent.click(screen.getByRole('link', { name: 'Go to the month' }))
    expect(card()).not.toBeNull()
    await userEvent.click(screen.getByRole('button', { name: 'Open panel' }))
    const panel = await screen.findByRole('complementary', { name: 'Ask AI' })
    expect(await within(panel).findByRole('list', { name: 'What changes' })).toBeInTheDocument()
    expect(prompts()).toHaveLength(1)
    expect(card()).toBeNull()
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
    expect(posts(server)[2]).toEqual({ retry: true })
    expect(within(log()).getByRole('button', { name: /See the change/ })).toBeInTheDocument()
  })
})

describe('the mode', () => {
  it('is a button in the box, kept, and the default for the next chat', async () => {
    const server = chatServer()
    await app()
    await userEvent.click(await screen.findByRole('button', { name: 'Mode: Asks before changes. Click to switch' }))
    expect(screen.getByRole('button', { name: 'Mode: Only answers. Click to switch' })).toHaveTextContent('Only answers')
    expect(screen.queryByRole('button', { name: 'Make a group called Holiday' })).toBeNull()
    expect(await box()).toHaveAttribute('placeholder', 'Ask about your money')
    await userEvent.type(await box(), 'Hi{Enter}')
    expect(server.sent('POST /chat/conversations')[0].body).toEqual({ mode: 'answer' })
    await server.turns[0].done({ text: 'Hello.' })
    await userEvent.click(screen.getByRole('button', { name: /Mode: Only answers/ }))
    expect(server.sent('PATCH /chat/conversations/c1')[0].body).toEqual({ mode: 'ask' })
    expect(localStorage.getItem('fc-chat-mode')).toBe('ask')
  })

  it('offers a change among the examples when changes can be asked for', async () => {
    chatServer({ status: { ...READY, hosted: false, host: null } })
    await app()
    expect(await screen.findByRole('button', { name: 'Make a group called Holiday' })).toBeInTheDocument()
    expect(await box()).toHaveAttribute('placeholder', 'Ask about your money, or ask for a change')
  })
})
