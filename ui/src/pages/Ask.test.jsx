import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, within, waitFor, fireEvent, act } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Link, Route, Routes, useLocation } from 'react-router-dom'
import { MemoryRouter } from '../test/router.jsx'
import { chatServer, READY } from '../test/chatServer.js'
import { PrivacyProvider } from '../contexts/PrivacyContext.jsx'
import { ToastProvider } from '../contexts/ToastContext.jsx'
import { ChatProvider } from '../contexts/ChatContext.jsx'
import { useOpenAsk } from '../lib/useOpenAsk.js'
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

// What choosing Ask Solon in search does with the words typed there.
function Search() {
  const openAsk = useOpenAsk()
  return <button type="button" onClick={event => openAsk(event.currentTarget.dataset.words)}>Search</button>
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
            <Search />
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
    expect(screen.queryByText('api.openai.com')).toBeNull()
    expect(await box()).toHaveFocus()
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()
  })

  it('says Fast, and names the model at a click, without where it runs', async () => {
    chatServer()
    app()
    const button = await screen.findByRole('button', { name: 'Model: Fast' })
    expect(button).toHaveTextContent(/^Fast$/)
    expect(screen.queryByText('GPT-6 Luna')).toBeNull()
    await userEvent.click(button)
    const menu = screen.getByRole('dialog', { name: 'Model' })
    expect(menu).toHaveFocus()
    expect(menu).toHaveTextContent('GPT-6 Luna')
    expect(menu).not.toHaveTextContent(/online|openai/i)
    const settings = within(menu).getByRole('link', { name: 'Open Settings' })
    expect(settings).toHaveAttribute('href', '/settings/assistant')
    await userEvent.tab()
    expect(settings).toHaveFocus()
    await userEvent.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(button).toHaveFocus()
  })

  it('sends an example as it is', async () => {
    const server = chatServer()
    app()
    await userEvent.click(await screen.findByRole('button', { name: 'Which payments repeat every month?' }))
    await waitFor(() => expect(server.turns).toHaveLength(1))
    expect(server.sent('POST /chat/conversations/c1/messages')[0].body).toEqual({ text: 'Which payments repeat every month?', mode: 'ask' })
    expect(server.sent('POST /chat/conversations')[0].body).toEqual({ mode: 'ask' })
  })

  it('has no trace of chat when it is not ready', async () => {
    chatServer({ status: { ...READY, state: 'not_passed', reason: 'This model did not pass the check.' } })
    app('/month')
    await act(async () => {})
    expect(screen.queryByRole('button', { name: 'Ask Solon' })).toBeNull()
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
    expect(within(log()).getByText('Thinking')).toBeInTheDocument()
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

  it('draws no HTML or image from the answer, and makes nothing to click of its links', async () => {
    const server = chatServer()
    app()
    await ask('Hello')
    await server.turns[0].done({ text: '<img src=x onerror=alert(1)> <script>x</script> ![p](https://evil.example/p) [go](https://evil.example) [no](javascript:alert(1))' })
    expect(log().querySelector('img, script')).toBeNull()
    expect(log().querySelector('a')).toBeNull()
    expect(log().textContent).toContain('go (https://evil.example)')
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
    expect(server.sent('POST /chat/conversations/c1/messages').map(c => c.body)).toEqual([{ text: 'How much on food?', mode: 'ask' }, { retry: true, mode: 'ask' }])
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

  it('does not take the log moving under a change of its size for the person', async () => {
    const server = chatServer()
    app()
    await ask('Hi')
    const el = log()
    let height = 400
    Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => 1000 })
    Object.defineProperty(el, 'clientHeight', { configurable: true, get: () => height })
    el.scrollTop = 600
    fireEvent.scroll(el)
    // The card opened under it: the log is shorter, and the browser says it scrolled.
    height = 200
    el.scrollTop = 500
    fireEvent.scroll(el)
    await server.turns[0].send('text', { delta: 'a' })
    expect(el.scrollTop).toBe(1000)
  })
})

describe('a block', () => {
  const answered = async block => {
    const server = chatServer()
    app()
    await ask('Hi')
    await server.turns[0].done({ text: 'Here.', blocks: [block] })
    return screen.getByRole('region', { name: block.title === 'Uncategorized, March 2026' ? 'No category, March 2026' : block.title })
  }

  it('says what its total counts, and writes rows as the Transactions list does', async () => {
    const block = await answered({
      kind: 'payments', title: 'Uncategorized, March 2026', count: 14, total: 8404, total_note: 'before refunds', more: 0, link: null,
      rows: [{ id: 't1', date: '2026-03-04', name: 'Corner Bakery', category: 'Uncategorized', amount: 240, direction: 'out' }],
    })
    expect(block).toHaveTextContent('14 transactions, total ₹8,404 before refunds')
    expect(block).toHaveTextContent('4 Mar 2026, No category')
    expect(block).toHaveTextContent('₹240.00')
    expect(block.textContent).not.toMatch(/−|Uncategorized/)
  })

  it('shows nothing for a count that is not known', async () => {
    const block = await answered({ kind: 'totals', title: 'Paid regularly', more: 0, link: '/money-map/2026-03',
      rows: [{ name: 'Gym', amount: 900, count: null }] })
    expect(block.textContent).not.toMatch(/null|transaction/)
    expect(within(block).getByRole('link', { name: 'Money Map' })).toHaveAttribute('href', '/money-map/2026-03')
  })

  it.each([
    ['/transactions?txn=t1', 'See in Transactions'], ['/month/2026-03', 'This month'], ['/statements', 'Statements'],
    ['/people/groups?group=g', 'People'], ['/check', 'Check'], ['/settings/rules', null], ['/monthly', null],
  ])('names the link to %s by where it goes', async (link, name) => {
    const block = await answered({ kind: 'totals', title: 'Totals', more: 0, link, rows: [{ name: 'A', amount: 1, count: 1 }] })
    expect(block.textContent).toMatch(/1 transaction(?!s)/)
    const found = within(block).queryByRole('link')
    expect(found?.textContent ?? null).toBe(name)
  })
})

describe('hidden amounts', () => {
  beforeEach(() => localStorage.setItem('fc_privacy_hidden', '1'))
  const readable = () => {
    const copy = document.body.cloneNode(true)
    copy.querySelector('[data-testid="where"]')?.remove()
    // A model's name is not an amount, whatever digits are in it.
    for (const button of copy.querySelectorAll('[aria-label^="Model: "]')) button.remove()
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

  it('covers a figure in the name of a row', async () => {
    const server = chatServer()
    app()
    await ask('Hi')
    await server.turns[0].done({ text: '.', blocks: [{ ...BLOCK, rows: [{ ...BLOCK.rows[0], name: 'Voucher ₹500' }] }] })
    expect(log().textContent).not.toContain('₹500')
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

async function fromSearch(text) {
  const search = screen.getByRole('button', { name: 'Search' })
  search.dataset.words = text
  await userEvent.click(search)
}
const msg = (id, role, text, more) => ({ id, role, created_at: new Date().toISOString(), text, figures: [], steps: [], blocks: [], stopped: null, ...more })
const kept = messages => ({ id: 'c1', title: 'Hi', mode: 'answer', messages })
const posts = server => server.sent('POST /chat/conversations/c1/messages').map(c => c.body)
// What the app then asks the server for is still on its way: wait for what it shows.
const focusWindow = () => act(async () => { window.dispatchEvent(new Event('focus')) })

describe('try again', () => {
  const failed = 'The model could not be reached.'

  it('asks the server to answer the stored question again, and replaces the failed answer', async () => {
    const server = chatServer()
    app()
    await ask('Hi')
    server.stored.c1 = kept([msg('1', 'user', 'Hi'), msg('2', 'assistant', 'Half an ans', { stopped: failed })])
    await server.turns[0].send('text', { delta: 'Half an ans' })
    await server.turns[0].send('error', { message: failed, can_retry: true })
    await within(log()).findByText('Half an ans')
    expect(within(log()).getAllByText(failed)).toHaveLength(1)
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await box()).toHaveFocus()
    expect(posts(server)).toEqual([{ text: 'Hi', mode: 'ask' }, { retry: true, mode: 'ask' }])
    expect(log().textContent).not.toContain('Half an ans')
    expect(within(log()).queryByText(failed)).toBeNull()
    await server.turns[1].done({ text: 'Whole.' })
    expect(within(log()).getAllByText('Hi')).toHaveLength(1)
  })

  it('sends the words again when the question was never stored', async () => {
    const server = chatServer()
    app()
    server.refuse = { status: 409, detail: 'The built-in model is answering another question.' }
    server.stored.c1 = kept([])
    await ask('Hi')
    await userEvent.click(await screen.findByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(posts(server)).toEqual([{ text: 'Hi', mode: 'ask' }, { text: 'Hi', mode: 'ask' }]))
    expect(within(log()).getAllByText('Hi')).toHaveLength(1)
  })
})

describe('after a stop or an error', () => {
  it('loads the kept conversation again, figures marked and title with it', async () => {
    const server = chatServer()
    app()
    await ask('Hi')
    await server.turns[0].send('text', { delta: 'About ₹900' })
    server.stored.c1 = { ...kept([msg('1', 'user', 'Hi'), msg('2', 'assistant', 'About ₹900', { figures: [{ start: 6, end: 10, found: false }], stopped: 'You stopped this answer.' })]), title: 'The kept title' }
    await userEvent.click(screen.getByRole('button', { name: 'Stop' }))
    await waitFor(() => expect(document.querySelector('[data-unfound]')).not.toBeNull())
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('The kept title')
    expect(server.turns[0].signal.aborted).toBe(true)
  })

  // Motion that is not reduced: the words are drawn at a pace, behind what has arrived.
  const moving = () => {
    window.matchMedia = query => ({ matches: query.includes('reduced') ? false : wide, media: query, addEventListener: () => {}, removeEventListener: () => {} })
  }
  const LONG = `${'word '.repeat(400)}THE-END`
  const answered = () => [...log().querySelectorAll('.md')].map(each => each.textContent).join('')

  it('draws the rest at its pace, and quickly, before the kept answer takes its place', async () => {
    moving()
    const server = chatServer()
    app()
    await ask('Hi')
    await server.turns[0].send('text', { delta: LONG })
    const sent = Date.now()
    await server.turns[0].done({ id: 'm1', text: LONG })
    expect(answered()).not.toContain('THE-END')
    await waitFor(() => expect(within(log()).getByRole('button', { name: 'Copy answer' })).toBeInTheDocument(), { timeout: 2000 })
    expect(Date.now() - sent).toBeLessThan(1500)
    expect(answered()).toContain('THE-END')
  })

  it('takes a finished answer as finished where Stop is pressed while it is still being drawn', async () => {
    moving()
    const server = chatServer()
    app()
    let decided = 0
    const hear = () => { decided++ }
    window.addEventListener('fc:undone', hear)
    await ask('Hi')
    await server.turns[0].send('text', { delta: LONG })
    await server.turns[0].done({ id: 'm1', text: LONG, blocks: [{ kind: 'change', id: 'x', at_once: true, summary: 'Put it in Travel' }] })
    // Said at once, however long the words take to be drawn.
    expect(decided).toBe(1)
    expect(answered()).not.toContain('THE-END')
    await userEvent.click(screen.getByRole('button', { name: 'Stop' }))
    expect(answered()).toContain('THE-END')
    expect(screen.queryByText('You stopped this answer.')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull()
    expect(within(log()).getByRole('button', { name: 'Copy answer' })).toBeInTheDocument()
    expect(decided).toBe(1)
    window.removeEventListener('fc:undone', hear)
  })

  it.each([
    ['stopped', async () => userEvent.click(screen.getByRole('button', { name: 'Stop' }))],
    ['failed', async server => server.turns[0].send('error', { message: "Couldn't get an answer.", can_retry: false })],
  ])('tells the other screens once of a change made at once in an answer that %s', async (_, end) => {
    const server = chatServer()
    app()
    let decided = 0
    const hear = () => { decided++ }
    window.addEventListener('fc:undone', hear)
    await ask('Hi')
    await server.turns[0].send('text', { delta: 'Moved.' })
    const made = msg('2', 'assistant', 'Moved.', { stopped: 'You stopped this answer.', blocks: [{ kind: 'change', id: 'x', at_once: true, summary: 'Put it in Travel' }] })
    server.stored.c1 = { ...kept([msg('1', 'user', 'Hi'), made]), title: 'The kept title' }
    await end(server)
    await waitFor(() => expect(decided).toBe(1))
    // Read again with nothing new in it, there is nothing to tell.
    await act(async () => { window.dispatchEvent(new Event('focus')) })
    await waitFor(() => expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('The kept title'))
    expect(decided).toBe(1)
    window.removeEventListener('fc:undone', hear)
  })

  it('adds nothing after Stop to what was on screen, whatever the server kept', async () => {
    moving()
    const server = chatServer()
    app()
    await ask('Hi')
    await server.turns[0].send('text', { delta: LONG })
    await waitFor(() => expect(answered()).toContain('word word'))
    server.stored.c1 = { ...kept([msg('1', 'user', 'Hi'), msg('2', 'assistant', LONG, { stopped: 'You stopped this answer.' })]), title: 'The kept title' }
    await userEvent.click(screen.getByRole('button', { name: 'Stop' }))
    const shown = answered()
    expect(shown).not.toContain('THE-END')
    // The kept answer has been read.
    await waitFor(() => expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('The kept title'))
    expect(answered()).toBe(shown)
  })

  it('waits for the server to have kept the stopped answer', async () => {
    const server = chatServer()
    app()
    await ask('Hi')
    await server.turns[0].send('text', { delta: 'Partly' })
    server.stored.c1 = kept([msg('1', 'user', 'Hi')])
    await userEvent.click(screen.getByRole('button', { name: 'Stop' }))
    await waitFor(() => expect(server.sent('GET /chat/conversations/c1')).not.toHaveLength(0))
    expect(within(log()).getByText('Partly')).toBeInTheDocument()
    server.stored.c1 = kept([msg('1', 'user', 'Hi'), msg('2', 'assistant', 'Partly kept', { stopped: 'You stopped this answer.' })])
    await waitFor(() => expect(server.sent('GET /chat/conversations/c1').length).toBeGreaterThan(1), { timeout: 3000 })
    await act(async () => { await new Promise(r => setTimeout(r, 20)) })
    // Kept longer than it was shown: what was on screen stays.
    expect(within(log()).getByText('Partly')).toBeInTheDocument()
    expect(within(log()).queryByText('Partly kept')).toBeNull()
  })
})

describe('the model’s name', () => {
  it('is its proper name where we know it, and its id where not', async () => {
    const server = chatServer()
    app()
    await userEvent.click(await screen.findByRole('button', { name: 'Model: Fast' }))
    const popover = screen.getByRole('dialog', { name: 'Model' })
    expect(popover).toHaveTextContent('GPT-6 Luna')
    expect(popover).not.toHaveTextContent('gpt-6-luna')

    server.status = { ...server.status, model: 'mistral:7b' }
    await act(async () => { window.dispatchEvent(new Event('focus')); await new Promise(r => setTimeout(r, 0)) })
    expect(popover).toHaveTextContent('mistral:7b')
  })

  it('closes on the way to Settings, with the chat still beside the page', async () => {
    chatServer()
    app('/month')
    await userEvent.click(await screen.findByRole('button', { name: 'Ask Solon' }))
    const button = await screen.findByRole('button', { name: 'Model: Fast' })
    await userEvent.click(button)
    await userEvent.click(screen.getByRole('link', { name: 'Open Settings' }))
    expect(screen.queryByRole('dialog', { name: 'Model' })).toBeNull()
    expect(button).toHaveFocus()
  })
})

describe('two tabs', () => {
  it('says an answer is being written elsewhere, without Try again, and shows it on coming back', async () => {
    const server = chatServer({ stored: { c1: { ...kept([msg('1', 'user', 'Hi')]), running: true } } })
    app('/ask/c1')
    expect(await screen.findByText('An answer is still being written.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
    server.stored.c1 = kept([msg('1', 'user', 'Hi'), msg('2', 'assistant', 'From the other tab.')])
    await focusWindow()
    expect(await within(log()).findByText('From the other tab.')).toBeInTheDocument()
    expect(screen.queryByText('An answer is still being written.')).toBeNull()
  })

  it.each([['first', [0, 1]], ['last', [1, 0]]])('shows what the latest look found when an earlier one answers %s', async (_when, order) => {
    const waiting = { ...kept([msg('1', 'user', 'Hi')]), running: true }
    const server = chatServer({ stored: { c1: waiting } })
    app('/ask/c1')
    expect(await screen.findByText('An answer is still being written.')).toBeInTheDocument()
    const answer = globalThis.fetch
    const looks = []
    vi.stubGlobal('fetch', vi.fn((url, options) => {
      if (url !== '/api/chat/conversations/c1') return answer(url, options)
      const found = structuredClone(server.stored.c1)
      return new Promise(resolve => { looks.push(() => resolve(Response.json(found))) })
    }))
    await focusWindow()
    server.stored.c1 = kept([msg('1', 'user', 'Hi'), msg('2', 'assistant', 'From the other tab.')])
    await focusWindow()
    expect(looks).toHaveLength(2)
    for (const i of order) await act(async () => { looks[i]() })
    expect(await within(log()).findByText('From the other tab.')).toBeInTheDocument()
  })

  it('offers Try again at once for a question that no turn is answering', async () => {
    const server = chatServer({ stored: { c1: { ...kept([msg('1', 'user', 'Hi')]), running: false } } })
    app('/ask/c1')
    expect(await screen.findByText('This question was not answered.')).toBeInTheDocument()
    expect(screen.queryByText('An answer is still being written.')).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(posts(server)).toEqual([{ retry: true, mode: 'ask' }]))
    await server.turns[0].done({ text: 'Answered now.' })
    expect(within(log()).getByText('Answered now.')).toBeInTheDocument()
    expect(within(log()).getAllByText('Hi')).toHaveLength(1)
  })

  it('loads again after a 409, keeping the words that were not taken', async () => {
    const server = chatServer({ stored: { c1: kept([msg('1', 'user', 'Hi'), msg('2', 'assistant', 'Hello.')]) } })
    app('/ask/c1')
    await within(await screen.findByTestId('chat-log')).findByText('Hello.')
    server.stored.c1 = { ...kept([...server.stored.c1.messages, msg('3', 'user', 'Asked in the other tab')]), running: true }
    server.refuse = { status: 409, detail: 'This conversation is still answering.' }
    const before = server.sent('GET /chat/status').length
    await ask('Mine')
    expect(await within(log()).findByText('Asked in the other tab')).toBeInTheDocument()
    expect(await box()).toHaveValue('Mine')
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
    expect(server.sent('GET /chat/status').length).toBeGreaterThan(before)
  })

  it('asks for the status again when the window is come back to', async () => {
    const server = chatServer()
    app()
    await box()
    server.status = { ...READY, hosted: false, host: null, model: 'mistral:7b' }
    await focusWindow()
    await userEvent.click(screen.getByRole('button', { name: 'Model: Fast' }))
    expect(screen.getByRole('dialog', { name: 'Model' })).toHaveTextContent('mistral:7b')
  })
})

describe('a question from search', () => {
  it('leaves a half written message in the box', async () => {
    const server = chatServer()
    app('/month')
    await userEvent.click(await screen.findByRole('button', { name: 'Ask Solon' }))
    await userEvent.type(await box(), 'half written')
    await fromSearch('zzq')
    await waitFor(() => expect(posts(server)).toEqual([{ text: 'zzq', mode: 'ask' }]))
    expect(await box()).toHaveValue('half written')
  })

  it('is not sent while an answer is being written, and waits in the box with the draft', async () => {
    const server = chatServer()
    app('/month')
    await userEvent.click(await screen.findByRole('button', { name: 'Ask Solon' }))
    await ask('Hi')
    await userEvent.type(await box(), 'draft{Enter}')
    await fromSearch('zzq')
    expect(server.turns).toHaveLength(1)
    expect(await box()).toHaveValue('draft\nzzq')
  })
})

it('closes the panel when chat stops being ready, and leaves it closed', async () => {
  const server = chatServer()
  app('/month')
  await userEvent.click(await screen.findByRole('button', { name: 'Ask Solon' }))
  server.status = { ...READY, state: 'not_checked' }
  await focusWindow()
  await waitFor(() => expect(screen.queryByRole('complementary')).toBeNull())
  server.status = { ...READY }
  await focusWindow()
  expect(await screen.findByRole('button', { name: 'Ask Solon' })).toBeInTheDocument()
  expect(screen.queryByRole('complementary')).toBeNull()
})

it('opens no conversation for an address that names part of the app', async () => {
  chatServer()
  app('/ask/constructor')
  expect(await screen.findByText(/This conversation is no longer here/)).toBeInTheDocument()
})

describe('the side panel', () => {
  async function open(server) {
    app('/month')
    await userEvent.click(await screen.findByRole('button', { name: 'Ask Solon' }))
    return { server }
  }
  const button = () => screen.queryByRole('button', { name: 'Ask Solon' })

  it('opens beside the page with the keyboard in its box, and gives it back on Close', async () => {
    await open(chatServer())
    const panel = screen.getByRole('complementary', { name: 'Ask Solon' })
    expect(within(panel).getByRole('textbox', { name: 'Your message' })).toHaveFocus()
    expect(button()).toBeNull()
    await userEvent.click(within(panel).getByRole('button', { name: 'Close' }))
    expect(screen.queryByRole('complementary')).toBeNull()
    expect(button()).toHaveFocus()
  })

  it('closes on Escape', async () => {
    await open(chatServer())
    await userEvent.keyboard('{Escape}')
    expect(screen.queryByRole('complementary')).toBeNull()
    expect(button()).toHaveFocus()
  })

  it('gives the keyboard back to what else opened it, or to the page once that has gone', async () => {
    chatServer()
    app('/month')
    await screen.findByRole('button', { name: 'Ask Solon' })
    await userEvent.click(screen.getByRole('button', { name: 'Search' }))
    await userEvent.keyboard('{Escape}')
    expect(screen.getByRole('button', { name: 'Search' })).toHaveFocus()
    const passing = document.body.appendChild(document.createElement('input'))
    passing.focus()
    fireEvent.click(screen.getByRole('button', { name: 'Search' }))
    passing.remove()
    await userEvent.type(await box(), '{Escape}')
    expect(screen.getByRole('main')).toHaveFocus()
  })

  it('leaves the button on a narrow window, where nothing is beside the page', async () => {
    await open(chatServer())
    expect(button()).toBeNull()
    wide = false
    await userEvent.click(screen.getByRole('link', { name: 'Go to chat' }))
    await userEvent.click(screen.getByRole('link', { name: 'Go to the month' }))
    expect(button()).toBeInTheDocument()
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

  it('is not shown on the Ask screen, keeps clear of the approval card and is left off paper', async () => {
    await open(chatServer())
    const panel = screen.getByRole('complementary', { name: 'Ask Solon' })
    expect(panel).toHaveAttribute('data-print-hide')
    expect(panel.getAttribute('style')).toContain('var(--approval-space, 0px)')
    await userEvent.click(screen.getByRole('link', { name: 'Go to chat' }))
    expect(screen.queryByRole('complementary')).toBeNull()
  })

  it('is the full screen on a narrow window', async () => {
    wide = false
    chatServer()
    app('/month')
    await userEvent.click(await screen.findByRole('button', { name: 'Ask Solon' }))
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
    const said = [...consent.querySelectorAll('p')].map(p => p.textContent.replace(/\s+/g, ' '))
    expect(said).toEqual([
      'Solon uses GPT-6 Luna at api.openai.com. It is sent your question as you type it, and what it looks up to answer: your accounts with their bank and the dates your statements cover, your categories, groups and rules, people with their UPI address and relationship, and transactions with their names, dates, notes, tags and bank descriptions.',
      'Amounts are replaced with placeholders and filled in on your computer. Counts, dates, zeros and the share of your income you kept are not. A provider that tried could still work some amounts out.',
      'It can prepare changes, and nothing changes without your approval.',
    ])
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(screen.queryByRole('list', { name: 'Examples' })).toBeNull()
  })

  it('can send amounts too, then agrees', async () => {
    const server = chatServer({ status: NEW })
    app()
    await userEvent.click(await screen.findByRole('switch', { name: 'Hide amounts from this online model' }))
    await waitFor(() => expect(screen.getByRole('region', { name: 'Before your first question' }).textContent).toMatch(/sent as they are/))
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

  it('shows the waiting question, and sends it as edited', async () => {
    const server = chatServer({ status: NEW })
    app('/month')
    await userEvent.click(await screen.findByRole('button', { name: 'Ask Solon' }))
    await fromSearch('zzq')
    const question = await screen.findByRole('textbox', { name: 'Your question' })
    expect(question).toHaveValue('zzq')
    await userEvent.type(question, ' edited')
    expect(server.turns).toHaveLength(0)
    await userEvent.click(screen.getByRole('button', { name: 'Agree and continue' }))
    await waitFor(() => expect(posts(server)).toEqual([{ text: 'zzq edited', mode: 'ask' }]))
  })

  it('drops the waiting question on Not now, and puts its words back in the box', async () => {
    const server = chatServer({ status: NEW })
    app('/month')
    await userEvent.click(await screen.findByRole('button', { name: 'Ask Solon' }))
    await fromSearch('zzq')
    await userEvent.click(await screen.findByRole('button', { name: 'Not now' }))
    await userEvent.click(screen.getByRole('button', { name: 'Ask Solon' }))
    expect(screen.queryByRole('textbox', { name: 'Your question' })).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: 'Agree and continue' }))
    expect(await box()).toHaveValue('zzq')
    expect(server.turns).toHaveLength(0)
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
    await waitFor(async () => expect(await box()).toHaveFocus())
    expect(screen.getByRole('heading', { name: 'What would you like to know?' })).toBeInTheDocument()
  })

  it('stops the answer being written when its conversation is deleted', async () => {
    const server = chatServer({ conversations: [{ id: 'c1', title: 'Hi', updated_at: '' }] })
    app()
    await ask('Hi')
    await userEvent.click(screen.getByRole('button', { name: 'Delete Hi' }))
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(server.turns[0].signal.aborted).toBe(true))
  })

  it.each([404, 422])('offers no Try again after a %i', async status => {
    const server = chatServer()
    app()
    server.refuse = { status, detail: 'Not that.' }
    await ask('Hi')
    expect(await within(await screen.findByTestId('chat-log')).findByText('Not that.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
  })

  it('takes direction marks out of a step', async () => {
    const server = chatServer()
    app()
    await ask('Hi')
    await server.turns[0].done({ text: '.', steps: [{ label: 'Looked at \u202eabc', failed: false }] })
    expect(log().textContent).toContain('Looked at abc')
  })

  it('gives the keyboard to the list when one that is not open is deleted', async () => {
    chatServer({ conversations, stored })
    app()
    await userEvent.click(await screen.findByRole('button', { name: 'Delete Food in March' }))
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(within(screen.getByTestId('recent')).getByRole('button', { name: 'New chat' })).toHaveFocus())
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

describe('under an answer', () => {
  const written = []
  beforeEach(() => {
    written.length = 0
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async t => { written.push(t) } } })
  })
  const stored = (more = {}) => {
    const message = (id, role, text, rest) => ({ id, role, text, created_at: '', figures: [], steps: [], blocks: [], stopped: null, ...rest })
    return { c1: { id: 'c1', title: 'Food', mode: 'ask', messages: [
      message('u1', 'user', 'First?'), message('a1', 'assistant', 'First answer.'),
      message('u2', 'user', 'Second?'), message('a2', 'assistant', 'You spent ₹8,404.', { blocks: [BLOCK], ...more }),
    ] } }
  }
  const actions = () => [...document.querySelectorAll('[data-actions]')]
  const buttons = el => within(el).queryAllByRole('button').map(b => b.getAttribute('aria-label'))

  it('has Copy and Try again on the latest, always in sight, and Copy on older ones when asked for', async () => {
    chatServer({ stored: stored() })
    app('/ask/c1')
    await screen.findByText('First answer.')
    const [older, latest] = actions()
    expect(buttons(older)).toEqual(['Copy answer'])
    expect(buttons(latest)).toEqual(['Copy answer', 'Try again'])
    expect(older).toHaveClass('opacity-0', 'group-hover:opacity-100', 'group-focus-within:opacity-100', 'pointer-coarse:opacity-100')
    expect(latest).not.toHaveClass('opacity-0')
  })

  it('shows the rows once, as a table', async () => {
    chatServer({ stored: stored() })
    app('/ask/c1')
    const block = await screen.findByRole('region', { name: 'Food & Dining, March 2026' })
    const table = within(block).getByRole('table', { name: 'Food & Dining, March 2026' })
    expect(within(table).getAllByRole('columnheader').map(c => c.textContent)).toEqual(['Date', 'Payee', 'Category', 'Amount'])
    expect(within(table).getAllByRole('row')).toHaveLength(3)
    expect(within(screen.getByTestId('chat-log')).getAllByText('Corner Bakery')).toHaveLength(1)
  })

  it('adds only the link where the answer’s own table holds the rows', async () => {
    chatServer({ stored: stored({ blocks: [{ ...BLOCK, rows: [], more: 0, in_answer: true }] }) })
    app('/ask/c1')
    const log = await screen.findByTestId('chat-log')
    expect(await within(log).findByRole('link', { name: 'See in Transactions' })).toBeInTheDocument()
    expect(within(log).queryByRole('table')).toBeNull()
    expect(within(log).queryByText(/Food & Dining, March/)).toBeNull()
    await userEvent.click(within(actions()[1]).getByRole('button', { name: 'Copy answer' }))
    await waitFor(() => expect(written).toEqual(['You spent ₹8,404.']))
  })

  it('copies the words with the rows under them', async () => {
    chatServer({ stored: stored() })
    app('/ask/c1')
    await screen.findByText('First answer.')
    await userEvent.click(within(actions()[1]).getByRole('button', { name: 'Copy answer' }))
    await waitFor(() => expect(written).toHaveLength(1))
    expect(written[0]).toBe('You spent ₹8,404.\n\nFood & Dining, March 2026\n4 Mar 2026\tCorner Bakery\tFood & Dining\t₹240.00\n2 Mar 2026\tRefund\tFood & Dining\t+₹350.00\n12 more')
  })

  it('copies no amount while amounts are hidden', async () => {
    localStorage.setItem('fc_privacy_hidden', '1')
    chatServer({ stored: stored() })
    app('/ask/c1')
    await screen.findByText('First answer.')
    await userEvent.click(within(actions()[1]).getByRole('button', { name: 'Copy answer' }))
    await waitFor(() => expect(written).toHaveLength(1))
    expect(written[0]).not.toMatch(/240|350|8,?404/)
    expect(written[0]).toContain('••••')
    localStorage.clear()
  })

  it('asks the question again from the latest', async () => {
    const server = chatServer({ stored: stored() })
    app('/ask/c1')
    await screen.findByText('First answer.')
    await userEvent.click(within(actions()[1]).getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(server.turns).toHaveLength(1))
    expect(server.sent('POST /chat/conversations/c1/messages')[0].body).toEqual({ retry: true, mode: 'ask' })
    expect(await box()).toHaveFocus()
  })

  describe('Try again at a finished answer', () => {
    async function asked() {
      const server = chatServer({ stored: stored() })
      app('/ask/c1')
      await screen.findByText('First answer.')
      await userEvent.click(within(actions()[1]).getByRole('button', { name: 'Try again' }))
      await waitFor(() => expect(server.turns).toHaveLength(1))
      return server
    }
    const old = () => within(screen.getByTestId('chat-log')).queryByText('You spent ₹8,404.')

    it('says it is being written where another window has just asked for it, and shows it', async () => {
      const server = chatServer({ stored: stored() })
      app('/ask/c1')
      await screen.findByText('First answer.')
      server.stored.c1 = { ...stored().c1, running: true }
      server.refuse = { status: 409, detail: 'This conversation is still answering.' }
      await userEvent.click(within(actions()[1]).getByRole('button', { name: 'Try again' }))
      expect(await screen.findByText('An answer is still being written.')).toBeInTheDocument()
      expect(old()).toBeInTheDocument()
      expect(within(screen.getByTestId('chat-log')).queryByRole('alert')).toBeNull()
      expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
      const after = stored().c1
      after.messages = [...after.messages.slice(0, -1), msg('a3', 'assistant', 'You spent ₹9,000.')]
      server.stored.c1 = after
      await focusWindow()
      expect(within(screen.getByTestId('chat-log')).getByText('You spent ₹9,000.')).toBeInTheDocument()
      expect(old()).toBeNull()
      expect(screen.queryByText('An answer is still being written.')).toBeNull()
    })

    it('puts the new one in its place', async () => {
      const server = await asked()
      await server.turns[0].send('text', { delta: 'Looking again.' })
      expect(old()).toBeNull()
      await server.turns[0].done({ id: 'a3', text: 'You spent ₹9,000.' })
      expect(await within(screen.getByTestId('chat-log')).findByText('You spent ₹9,000.')).toBeInTheDocument()
      expect(old()).toBeNull()
    })

    it.each([
      ['fails', { message: 'The model could not be reached.', can_retry: true, kept: true }, ''],
      ['fails after some words', { message: 'The model could not be reached.', can_retry: true, kept: true }, 'Half of '],
    ])('keeps the old one, saying why, where the new one %s', async (_, error, words) => {
      const server = await asked()
      if (words) await server.turns[0].send('text', { delta: words })
      await server.turns[0].send('error', error)
      await server.turns[0].close()
      expect(old()).toBeInTheDocument()
      expect(screen.getByRole('region', { name: 'Food & Dining, March 2026' })).toBeInTheDocument()
      expect(within(screen.getByTestId('chat-log')).getByRole('alert')).toHaveTextContent('The model could not be reached.')
      expect(within(screen.getByTestId('chat-log')).queryByText(/Half of/)).toBeNull()
      await userEvent.click(within(within(screen.getByTestId('chat-log')).getByRole('alert')).getByRole('button', { name: 'Try again' }))
      await waitFor(() => expect(server.turns).toHaveLength(2))
      expect(server.sent('POST /chat/conversations/c1/messages').map(c => c.body)).toEqual([{ retry: true, mode: 'ask' }, { retry: true, mode: 'ask' }])
    })

    it('keeps the old one, and asks again the same way, where the request is refused', async () => {
      const server = chatServer({ stored: stored() })
      app('/ask/c1')
      await screen.findByText('First answer.')
      server.refuse = { status: 500, detail: 'Something broke.' }
      await userEvent.click(within(actions()[1]).getByRole('button', { name: 'Try again' }))
      await waitFor(() => expect(within(screen.getByTestId('chat-log')).getByRole('alert')).toHaveTextContent('Something broke.'))
      expect(old()).toBeInTheDocument()
      await userEvent.click(within(within(screen.getByTestId('chat-log')).getByRole('alert')).getByRole('button', { name: 'Try again' }))
      await waitFor(() => expect(server.turns).toHaveLength(1))
      expect(server.sent('POST /chat/conversations/c1/messages').map(c => c.body)).toEqual([{ retry: true, mode: 'ask' }, { retry: true, mode: 'ask' }])
    })

    it.each([['before a word', ''], ['after some words', 'Half of ']])('keeps the old one, saying it stopped, where it is stopped %s', async (_, words) => {
      const server = await asked()
      if (words) await server.turns[0].send('text', { delta: words })
      await userEvent.click(screen.getByRole('button', { name: 'Stop' }))
      await act(async () => { await new Promise(r => setTimeout(r, 30)) })
      const log = within(screen.getByTestId('chat-log'))
      expect(old()).toBeInTheDocument()
      expect(log.queryByText(/Half of/)).toBeNull()
      expect(log.getByRole('alert')).toHaveTextContent('Stopped. The earlier answer stays.')
      await userEvent.click(log.getByRole('button', { name: 'Try again' }))
      await waitFor(() => expect(server.turns).toHaveLength(2))
    })

    it('shows the new one where stopping it found a change already asked for', async () => {
      const server = await asked()
      const found = stored().c1
      server.stored.c1 = { ...found, messages: [...found.messages.slice(0, -1), { ...found.messages.at(-1), id: 'a3', text: 'Asked for.', blocks: [], stopped: 'You stopped this answer.' }] }
      await userEvent.click(screen.getByRole('button', { name: 'Stop' }))
      expect(await within(screen.getByTestId('chat-log')).findByText('Asked for.')).toBeInTheDocument()
      expect(old()).toBeNull()
    })

    it('is not offered where an earlier answer to the same question asked for a change', async () => {
      const found = stored()
      const [first, , second, last] = found.c1.messages
      found.c1.messages = [first, second, { ...last, id: 'a0', blocks: [{ kind: 'change', id: 'x', at_once: true, summary: 'Done' }] }, last]
      chatServer({ stored: found })
      app('/ask/c1')
      await waitFor(() => expect(actions()).toHaveLength(2))
      expect(buttons(actions()[1])).not.toContain('Try again')
    })
  })

  it('offers no other try at an answer that asked for a change', async () => {
    chatServer({ stored: stored({ blocks: [{ kind: 'change', id: 'x', at_once: true, summary: 'Done' }] }) })
    app('/ask/c1')
    await screen.findByText('First answer.')
    expect(buttons(actions()[1])).not.toContain('Try again')
  })

  it('offers another try beside an answer that was stopped, after a reload too', async () => {
    const server = chatServer({ stored: stored({ stopped: 'You stopped this answer.', blocks: [] }) })
    app('/ask/c1')
    await userEvent.click(await within(await screen.findByTestId('chat-log')).findByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(server.turns).toHaveLength(1))
  })
})

describe('amounts hidden after an answer was read out', () => {
  it('are hidden in what was read out too', async () => {
    const server = chatServer()
    app()
    await ask('How much on food?')
    await server.turns[0].done({ text: 'You spent ₹8,404.' })
    const said = screen.getByTestId('chat-announcement')
    expect(said).toHaveTextContent('8,404')
    await userEvent.keyboard('{Escape}')
    act(() => document.activeElement.blur())
    await userEvent.keyboard('{Shift>}P{/Shift}')
    expect(said).not.toHaveTextContent('8,404')
  })
})

describe('an update that asks for a new check', () => {
  const REASON = 'The check has changed with this update. Check this model again to use Solon.'
  const OUTDATED = { ...READY, state: 'not_checked', reason: REASON, outdated: true }
  const stored = { c1: { id: 'c1', title: 'Food', mode: 'ask', messages: [
    { id: 'u1', role: 'user', text: 'First?', created_at: '', blocks: [] },
    { id: 'a1', role: 'assistant', text: 'First answer.', created_at: '', figures: [], steps: [], blocks: [], stopped: null },
  ] } }
  const refocus = () => act(async () => { window.dispatchEvent(new Event('focus')); await new Promise(r => setTimeout(r, 0)) })

  it('keeps the conversations readable, with the check where the box would be', async () => {
    const server = chatServer({ status: OUTDATED, stored })
    app('/ask/c1')
    expect(await screen.findByText('First answer.')).toBeInTheDocument()
    expect(where()).toBe('/ask/c1')
    expect(screen.getByText(REASON)).toBeInTheDocument()
    expect(screen.queryByRole('textbox', { name: 'Your message' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Copy answer' })).toBeInTheDocument()
    expect(server.sent('POST /chat/check')).toHaveLength(0)

    await userEvent.click(screen.getByRole('button', { name: 'Check this model' }))
    expect(server.sent('POST /chat/check')).toHaveLength(1)
    expect(await screen.findByRole('progressbar', { name: 'Checking this model' })).toBeInTheDocument()
    expect(screen.getByText('0 of 24 questions')).toBeInTheDocument()

    await refocus()
    expect(screen.getByRole('progressbar', { name: 'Checking this model' })).toBeInTheDocument()

    server.status = { ...READY }
    await refocus()
    expect(await box()).toBeInTheDocument()
  })

  it('takes the keyboard to the check, and back to the box once the model is ready', async () => {
    const server = chatServer({ stored })
    app('/ask/c1')
    await userEvent.click(await box())
    server.status = { ...OUTDATED }
    await refocus()
    expect(screen.getByRole('button', { name: 'Check this model' })).toHaveFocus()
    await userEvent.keyboard('{Enter}')
    expect(await screen.findByRole('button', { name: 'Stop' })).toHaveFocus()
    server.status = { ...READY }
    await refocus()
    expect(await box()).toHaveFocus()
  })

  it('leaves an open panel open and keeps what was being typed', async () => {
    const server = chatServer()
    app('/month')
    await userEvent.click(await screen.findByRole('button', { name: 'Ask Solon' }))
    await userEvent.type(await box(), 'half a question')
    server.status = { ...OUTDATED }
    await refocus()
    const panel = screen.getByRole('complementary', { name: 'Ask Solon' })
    expect(within(panel).getByRole('button', { name: 'Check this model' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Ask Solon' })).toBeNull()
    server.status = { ...READY }
    await refocus()
    expect(await box()).toHaveValue('half a question')
  })

  it('keeps nothing of it once the server no longer says so', async () => {
    const server = chatServer({ status: OUTDATED, stored })
    app('/ask/c1')
    await screen.findByText('First answer.')
    server.status = { ...server.status, outdated: false }
    await refocus()
    expect(where()).toBe('/settings/assistant')
  })

  it('changes nothing where the server does not say so', async () => {
    chatServer({ status: { ...OUTDATED, outdated: undefined }, stored })
    app('/ask/c1')
    expect(await screen.findByText('Assistant settings')).toBeInTheDocument()
  })
})
