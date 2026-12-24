import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, within, waitFor, fireEvent, act } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Link, Route, Routes, useLocation } from 'react-router-dom'
import { MemoryRouter } from '../test/router.jsx'
import { chatServer, READY } from '../test/chatServer.js'
import { PrivacyProvider } from '../contexts/PrivacyContext.jsx'
import { ToastProvider } from '../contexts/ToastContext.jsx'
import { ChatProvider } from '../contexts/ChatContext.jsx'
import ChatPanel from '../components/chat/ChatPanel.jsx'
import RecentChats from '../components/chat/RecentChats.jsx'
import { PageHeader } from '../components/ui'
import Ask from './Ask.jsx'

let wide
beforeEach(() => {
  wide = true
  window.matchMedia = query => ({ matches: wide, media: query, addEventListener: () => {}, removeEventListener: () => {} })
})
afterEach(() => { vi.unstubAllGlobals(); delete window.matchMedia })

function Where() {
  return <p data-testid="where">{useLocation().pathname}</p>
}

function app(path = '/ask') {
  return render(
    <PrivacyProvider>
      <ToastProvider>
        <ChatProvider>
          <MemoryRouter initialEntries={[path]}>
            <Where />
            <Link to="/month">Go to the month</Link>
            <Link to="/ask">Go to chat</Link>
            <RecentChats />
            <Routes>
              <Route path="/ask/:id?" element={<Ask />} />
              <Route path="/month" element={<main id="main" tabIndex={-1}><PageHeader title="December" /></main>} />
              <Route path="/settings/assistant" element={<p>Assistant settings</p>} />
            </Routes>
            <ChatPanel />
          </MemoryRouter>
        </ChatProvider>
      </ToastProvider>
    </PrivacyProvider>,
  )
}

const box = () => screen.findByRole('textbox', { name: 'Your message' })
const where = () => screen.getByTestId('where').textContent
const log = () => screen.getByTestId('chat-log')
async function ask(text) {
  await userEvent.type(await box(), `${text}{Enter}`)
}

const BLOCK = {
  kind: 'payments', title: 'Food & Dining, March 2026', count: 14, total: 8404,
  rows: [
    { id: 't1', date: '2026-03-04', name: 'Corner Bakery', category: 'Food & Dining', amount: 240, direction: 'out' },
    { id: 't2', date: '2026-03-02', name: 'Refund', category: 'Food & Dining', amount: 350, direction: 'in' },
  ],
  more: 12, link: '/transactions?category=Food+%26+Dining&month=2026-03',
}

describe('the empty state', () => {
  it('asks, offers four examples that fit any ledger, and says where the model runs', async () => {
    chatServer()
    app()
    expect(await screen.findByRole('heading', { name: 'What would you like to know?' })).toBeInTheDocument()
    const examples = within(screen.getByRole('list', { name: 'Examples' })).getAllByRole('button')
    expect(examples).toHaveLength(4)
    for (const example of examples) expect(example.textContent).not.toMatch(/\bI\b|\bmy\b|January|February|March|April|May|June|July|August|September|October|November|December/)
    expect(screen.getByRole('link', { name: 'api.openai.com' })).toHaveAttribute('href', '/settings/assistant')
    expect(await box()).toHaveFocus()
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()
  })

  it('says On this computer for a model that runs here', async () => {
    chatServer({ status: { ...READY, hosted: false, host: null } })
    app()
    expect(await screen.findByRole('link', { name: 'On this computer' })).toBeInTheDocument()
  })

  it('sends an example as it is', async () => {
    const server = chatServer()
    app()
    await userEvent.click(await screen.findByRole('button', { name: 'Which payments repeat every month?' }))
    await waitFor(() => expect(server.turns).toHaveLength(1))
    expect(server.sent('POST /chat/conversations/c1/messages')[0].body).toEqual({ text: 'Which payments repeat every month?' })
    expect(server.sent('POST /chat/conversations')[0].body).toEqual({ mode: 'answer' })
  })

  it('has no trace of chat when it is not ready', async () => {
    chatServer({ status: { ...READY, state: 'not_passed', reason: 'This model did not pass the check.' } })
    app('/month')
    await act(async () => {})
    expect(screen.queryByRole('button', { name: 'Ask AI' })).toBeNull()
    await userEvent.click(screen.getByRole('link', { name: 'Go to chat' }))
    expect(await screen.findByText('Assistant settings')).toBeInTheDocument()
  })
})

describe('the box', () => {
  it('makes a new line on Shift+Enter, and waits for an input method', async () => {
    const server = chatServer()
    app()
    await userEvent.type(await box(), 'one{Shift>}{Enter}{/Shift}two')
    expect(await box()).toHaveValue('one\ntwo')
    fireEvent.keyDown(await box(), { key: 'Enter', isComposing: true })
    fireEvent.keyDown(await box(), { key: 'Enter', keyCode: 229 })
    expect(server.turns).toHaveLength(0)
    expect(await box()).toHaveAttribute('maxlength', '4000')
  })
})

describe('an answer', () => {
  it('shows the step while waiting, the words as they arrive, then the block and the steps folded', async () => {
    const server = chatServer()
    app()
    await ask('How much on food?')
    expect(where()).toBe('/ask/c1')
    expect(within(log()).getByText('How much on food?')).toBeInTheDocument()
    expect(within(log()).getByText('Looking through your transactions')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Stop' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Send' })).toBeNull()
    const turn = server.turns[0]

    await turn.send('text', { delta: 'Let me look.' })
    await turn.send('reset', {})
    expect(log().textContent).not.toContain('Let me look')
    await turn.send('step', { id: '1', label: 'Looked at March 2026', state: 'started' })
    expect(within(log()).getByText('Looked at March 2026')).toBeInTheDocument()
    await turn.send('step', { id: '1', label: 'Looked at March 2026', state: 'finished' })
    const bytes = new TextEncoder().encode('event: text\ndata: {"delta":"You spent ₹8,"}\n\n')
    await turn.raw(bytes.slice(0, bytes.length - 6))
    await turn.raw(bytes.slice(bytes.length - 6))
    await turn.send('text', { delta: '054 on food.' })
    expect(log().textContent).toContain('You spent ₹8,054 on food.')

    const announced = screen.getByTestId('chat-announcement')
    expect(announced.textContent).toBe('Writing an answer')

    await turn.done({
      text: 'You spent ₹8,054 on food.', figures: [{ start: 10, end: 16, found: true }],
      steps: [{ label: 'Looked at March 2026', failed: false }, { label: 'Searched food', failed: true }],
      blocks: [BLOCK],
    }, 'Food in March')

    expect(announced.textContent).toBe('You spent ₹8,054 on food.')
    expect(screen.getByRole('heading', { level: 1, name: 'Food in March' })).toBeInTheDocument()
    const steps = log().querySelector('details')
    expect(steps.open).toBe(false)
    expect(steps.textContent).toContain('Searched food')
    expect(steps.textContent).toContain('did not work')
    const block = within(log()).getByRole('region', { name: 'Food & Dining, March 2026' })
    expect(block.textContent).toContain('14 transactions')
    expect(block.textContent).toContain('₹8,404')
    expect(block.textContent).toContain('+₹350')
    expect(block.textContent).toContain('12 more')
    expect(within(block).getByRole('link', { name: 'See in Transactions' })).toHaveAttribute('href', BLOCK.link)
    expect(screen.getByRole('button', { name: 'Send' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull()
    expect(within(screen.getByTestId('recent')).getByRole('link', { name: 'Food in March' })).toBeInTheDocument()
  })

  it('draws a totals block, and never links outside the app', async () => {
    const server = chatServer()
    app()
    await ask('Where does it go?')
    await server.turns[0].done({
      text: 'Mostly rent.',
      blocks: [{ kind: 'totals', title: 'By category', rows: [{ name: 'Rent', amount: 25000, count: 1 }], more: 0, link: '//evil.example' }],
    })
    const block = within(log()).getByRole('region', { name: 'By category' })
    expect(block.textContent).toContain('Rent')
    expect(block.textContent).toContain('1 transaction')
    expect(within(block).queryByRole('link')).toBeNull()
  })

  it('draws no HTML, image or outside link from the answer', async () => {
    const server = chatServer()
    app()
    await ask('Hello')
    await server.turns[0].done({ text: '<img src=x onerror=alert(1)> <script>x</script> ![p](https://evil.example/p) [go](https://evil.example)' })
    expect(log().querySelector('img, script, a')).toBeNull()
  })

  it('says what went wrong in the middle, and tries the same question again', async () => {
    const server = chatServer()
    app()
    await ask('How much on food?')
    await server.turns[0].send('text', { delta: 'You spent' })
    await server.turns[0].send('error', { message: 'The model could not be reached.', can_retry: true })
    await server.turns[0].close()
    expect(within(log()).getByText('The model could not be reached.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Send' })).toBeInTheDocument()
    await userEvent.click(within(log()).getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(server.turns).toHaveLength(2))
    expect(server.sent('POST /chat/conversations/c1/messages').map(c => c.body.text)).toEqual(['How much on food?', 'How much on food?'])
    expect(within(log()).getAllByText('How much on food?')).toHaveLength(1)
    expect(within(log()).queryByText('The model could not be reached.')).toBeNull()
  })

  it('offers no retry when the server says it would not help', async () => {
    const server = chatServer()
    app()
    await ask('Hi')
    await server.turns[0].send('error', { message: 'This could not be answered.', can_retry: false })
    expect(within(log()).queryByRole('button', { name: 'Try again' })).toBeNull()
  })

  it('says so when the connection ends without a last event', async () => {
    const server = chatServer()
    app()
    await ask('Hi')
    await server.turns[0].send('text', { delta: 'Half an' })
    await server.turns[0].close()
    expect(within(log()).getByText('The answer was cut off.')).toBeInTheDocument()
    expect(within(log()).getByRole('button', { name: 'Try again' })).toBeInTheDocument()
  })

  it('shows why a message was refused', async () => {
    const server = chatServer()
    server.refuse = { status: 409, detail: 'An answer is already being written here.' }
    app()
    await ask('Hi')
    expect(await within(log()).findByText('An answer is already being written here.')).toBeInTheDocument()
  })

  it('stops when asked, keeping what had arrived', async () => {
    const server = chatServer()
    app()
    await ask('Hi')
    await server.turns[0].send('text', { delta: 'Half an answer' })
    await userEvent.click(screen.getByRole('button', { name: 'Stop' }))
    expect(server.turns[0].signal.aborted).toBe(true)
    expect(log().textContent).toContain('Half an answer')
    expect(within(log()).getByText('You stopped this answer.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Send' })).toBeInTheDocument()
    expect(await box()).toHaveFocus()
  })

  it('goes on while the person is on another page', async () => {
    const server = chatServer()
    app()
    await ask('Hi')
    await server.turns[0].send('text', { delta: 'One ' })
    await userEvent.click(screen.getByRole('link', { name: 'Go to the month' }))
    expect(screen.queryByTestId('chat-log')).toBeNull()
    await server.turns[0].send('text', { delta: 'two ' })
    await userEvent.click(screen.getByRole('link', { name: 'Go to chat' }))
    expect(where()).toBe('/ask/c1')
    expect(log().textContent).toContain('One two')
    await server.turns[0].done({ text: 'One two three.' })
    expect(log().textContent).toContain('One two three.')
    expect(server.turns[0].signal.aborted).toBe(false)
  })

  it('keeps the conversation when stopped before it was made', async () => {
    const server = chatServer()
    app()
    const answer = window.fetch.getMockImplementation()
    let make
    window.fetch.mockImplementation((url, options) => (url === '/api/chat/conversations' && options?.method === 'POST'
      ? new Promise(resolve => { make = () => resolve(answer(url, options)) })
      : answer(url, options)))
    await ask('Hi')
    await userEvent.click(screen.getByRole('button', { name: 'Stop' }))
    await act(async () => make())
    await waitFor(() => expect(where()).toBe('/ask/c1'))
    expect(server.turns).toHaveLength(0)
    await ask('Again')
    await waitFor(() => expect(server.turns).toHaveLength(1))
    expect(server.sent('POST /chat/conversations')).toHaveLength(1)
  })

  it('stays at the end when the room for the thread changes', async () => {
    let resized
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback) { resized = callback }
      observe() {}
      disconnect() {}
    })
    chatServer()
    app()
    await ask('Hi')
    const el = log()
    Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => 1000 })
    el.scrollTop = 0
    act(() => resized())
    expect(el.scrollTop).toBe(1000)
  })

  it('keeps the view where the person scrolled to', async () => {
    const server = chatServer()
    app()
    await ask('Hi')
    const el = log()
    Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => 1000 })
    Object.defineProperty(el, 'clientHeight', { configurable: true, get: () => 400 })
    el.scrollTop = 600
    fireEvent.scroll(el)
    await server.turns[0].send('text', { delta: 'a' })
    expect(el.scrollTop).toBe(1000)
    el.scrollTop = 100
    fireEvent.scroll(el)
    await server.turns[0].send('text', { delta: 'b' })
    expect(el.scrollTop).toBe(100)
  })
})

describe('hidden amounts', () => {
  beforeEach(() => localStorage.setItem('fc_privacy_hidden', '1'))
  const readable = () => {
    const copy = document.body.cloneNode(true)
    copy.querySelector('[data-testid="where"]')?.remove()
    return copy.textContent + [...copy.querySelectorAll('[aria-label]')].map(n => n.getAttribute('aria-label')).join(' ')
  }

  it('shows every digit as a dot while the answer arrives and after', async () => {
    const server = chatServer()
    app()
    await ask('Is 8054 a lot?')
    expect(readable()).not.toMatch(/\d/)
    await server.turns[0].send('step', { id: '1', label: 'Looking for 23685', state: 'started' })
    expect(readable()).not.toMatch(/\d/)
    await server.turns[0].send('text', { delta: 'You spent 41200 in 14 payments' })
    expect(readable()).not.toMatch(/\d/)
    await server.turns[0].done({
      text: '41200 and ₹8,054.\n\n8054. The first\n\n| Month | Total |\n|---|---|\n| March 2026 | 23685 |',
      figures: [{ start: 10, end: 16, found: false }],
      steps: [{ label: 'Looked for 23685', failed: false }],
      blocks: [BLOCK],
    }, 'Over 500')
    for (const node of document.querySelectorAll('[data-privacy-mask]')) node.remove()
    expect(log().textContent.replace(/\d+ (Mar|transactions?|more)( \d{4})?/g, '')).not.toMatch(/\d/)
    for (const list of log().querySelectorAll('ol')) expect(list.getAttribute('start')).toBeNull()
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Over •••')
    expect(screen.getByTestId('chat-announcement').textContent).not.toMatch(/\d/)
  })

  it('covers a kept conversation, its title in the list and the question to delete it', async () => {
    const message = (role, text, more) => ({ id: role, role, created_at: '', text, figures: [], steps: [], blocks: [], stopped: null, ...more })
    chatServer({
      conversations: [{ id: 'a', title: 'Is 8054 a lot?', updated_at: '' }],
      stored: { a: { id: 'a', title: 'Is 8054 a lot?', mode: 'answer', messages: [
        message('user', 'Is 8054 a lot?'),
        message('assistant', 'Not 23685.', { steps: [{ label: 'Looked for 8054', failed: false }, { label: 'Looked for 2', failed: false }] }),
      ] } },
    })
    app('/ask/a')
    await within(await screen.findByTestId('chat-log')).findByText(/Not/)
    expect(readable().replace('and 1 more', '')).not.toMatch(/\d/) // a count of steps
    await userEvent.click(screen.getByRole('button', { name: /^Delete Is/ }))
    expect(screen.getByRole('dialog').textContent).not.toMatch(/\d/)
  })
})

describe('what a screen reader is told', () => {
  it('says which figure was not found, and reads a table as its cells', async () => {
    const server = chatServer()
    app()
    await ask('Spending?')
    await server.turns[0].done({
      text: '**About** ₹900 in all.\n\n| Month | Total |\n|---|--:|\n| March | ₹400 |\n\n- one\n- two',
      figures: [{ start: 10, end: 14, found: false }],
    })
    expect(screen.getByTestId('chat-announcement').textContent).toBe(
      'About ₹900 (not found in your transactions) in all. Month, Total. March, ₹400. one. two.')
  })
})

describe('the side panel', () => {
  async function open(server) {
    app('/month')
    const button = await screen.findByRole('button', { name: 'Ask AI' })
    await userEvent.click(button)
    return { server, button }
  }

  it('opens beside the page with the keyboard in its box, and gives it back on Close', async () => {
    const { button } = await open(chatServer())
    const panel = screen.getByRole('complementary', { name: 'Ask AI' })
    expect(within(panel).getByRole('textbox', { name: 'Your message' })).toHaveFocus()
    expect(button).toHaveAttribute('aria-expanded', 'true')
    await userEvent.click(within(panel).getByRole('button', { name: 'Close' }))
    expect(screen.queryByRole('complementary')).toBeNull()
    expect(button).toHaveFocus()
  })

  it('closes on Escape', async () => {
    const { button } = await open(chatServer())
    await userEvent.keyboard('{Escape}')
    expect(screen.queryByRole('complementary')).toBeNull()
    expect(button).toHaveFocus()
  })

  it('goes full screen with the same conversation while it is being written', async () => {
    const { server } = await open(chatServer())
    await ask('Hi')
    await server.turns[0].send('text', { delta: 'One ' })
    await userEvent.click(screen.getByRole('button', { name: 'Open full' }))
    expect(where()).toBe('/ask/c1')
    expect(screen.queryByRole('complementary')).toBeNull()
    expect(await box()).toHaveFocus()
    await server.turns[0].send('text', { delta: 'two' })
    expect(log().textContent).toContain('One two')
    expect(server.turns[0].signal.aborted).toBe(false)
  })

  it('is the full screen on a narrow window', async () => {
    wide = false
    chatServer()
    app('/month')
    await userEvent.click(await screen.findByRole('button', { name: 'Ask AI' }))
    expect(where()).toBe('/ask')
    expect(screen.queryByRole('complementary')).toBeNull()
  })
})

describe('the first time with a hosted model', () => {
  const NEW = { ...READY, consent_needed: true }

  it('names the host and what is sent, and takes the place of the box', async () => {
    chatServer({ status: NEW })
    app()
    const consent = await screen.findByRole('region', { name: 'Before your first question' })
    expect(consent.textContent).toContain('api.openai.com')
    for (const sent of [/your question/i, /category and account names/i, /payments it finds/i, /Amounts are hidden/i]) {
      expect(consent.textContent).toMatch(sent)
    }
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(screen.queryByRole('list', { name: 'Examples' })).toBeNull()
  })

  it('can send amounts too, then agrees', async () => {
    const server = chatServer({ status: NEW })
    app()
    await userEvent.click(await screen.findByRole('switch', { name: 'Hide amounts from this online model' }))
    await waitFor(() => expect(screen.getByRole('region', { name: 'Before your first question' }).textContent).toMatch(/Amounts are sent/))
    await userEvent.click(screen.getByRole('button', { name: 'Agree and continue' }))
    expect(await box()).toHaveFocus()
    expect(server.sent('PUT /chat/settings').map(c => c.body)).toEqual([{ hide_amounts: false }, { agree: true }])
  })

  it('leaves the chat on Not now', async () => {
    chatServer({ status: NEW })
    app()
    await userEvent.click(await screen.findByRole('button', { name: 'Not now' }))
    expect(where()).toBe('/month')
  })
})

describe('conversations', () => {
  const conversations = [{ id: 'a', title: 'Food in March', updated_at: '2026-12-24T10:00:00Z' }]
  const stored = { a: { id: 'a', title: 'Food in March', mode: 'answer', messages: [
    { id: '1', role: 'user', created_at: '', text: 'How much on food?', figures: [], steps: [], blocks: [], stopped: null },
    { id: '2', role: 'assistant', created_at: '', text: 'A lot.', figures: [], steps: [], blocks: [], stopped: 'This took too long.' },
  ] } }

  it('opens a stored one, with why it stopped', async () => {
    chatServer({ conversations, stored })
    app()
    await userEvent.click(await within(screen.getByTestId('recent')).findByRole('link', { name: 'Food in March' }))
    expect(await within(log()).findByText('A lot.')).toBeInTheDocument()
    expect(within(log()).getByText('This took too long.')).toBeInTheDocument()
  })

  it('says when one is gone', async () => {
    chatServer({ conversations })
    app('/ask/zzz')
    expect(await screen.findByText(/This conversation is no longer here/)).toBeInTheDocument()
  })

  it('deletes one from its row, after asking', async () => {
    const server = chatServer({ conversations, stored })
    app('/ask/a')
    await within(await screen.findByTestId('chat-log')).findByText('A lot.')
    await userEvent.click(screen.getByRole('button', { name: 'Delete Food in March' }))
    const dialog = screen.getByRole('dialog', { name: 'Delete this conversation?' })
    expect(server.sent('DELETE /chat/conversations/a')).toHaveLength(0)
    await userEvent.click(within(dialog).getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(server.sent('DELETE /chat/conversations/a')).toHaveLength(1))
    expect(where()).toBe('/ask')
    expect(screen.queryByRole('link', { name: 'Food in March' })).toBeNull()
    expect(screen.getByRole('heading', { name: 'What would you like to know?' })).toBeInTheDocument()
  })

  it('starts a new one from New chat', async () => {
    chatServer({ conversations, stored })
    app('/ask/a')
    await within(await screen.findByTestId('chat-log')).findByText('A lot.')
    await userEvent.click(within(screen.getByTestId('recent')).getByRole('button', { name: 'New chat' }))
    expect(where()).toBe('/ask')
    expect(screen.getByRole('heading', { name: 'What would you like to know?' })).toBeInTheDocument()
  })
})
