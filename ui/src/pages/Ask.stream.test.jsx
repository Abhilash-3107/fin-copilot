import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, within, act, fireEvent, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Route, Routes } from 'react-router-dom'
import { MemoryRouter } from '../test/router.jsx'
import { chatServer } from '../test/chatServer.js'
import { PrivacyProvider } from '../contexts/PrivacyContext.jsx'
import { ToastProvider } from '../contexts/ToastContext.jsx'
import { ChatProvider } from '../contexts/ChatContext.jsx'
import Ask from './Ask.jsx'

const drawn = vi.hoisted(() => ({ messages: 0, blocks: [] }))
vi.mock('../components/chat/Message.jsx', async importOriginal => {
  const { default: Message } = await importOriginal()
  return { default: props => { drawn.messages += 1; return <Message {...props} /> } }
})
vi.mock('react-markdown', async importOriginal => {
  const { default: ReactMarkdown } = await importOriginal()
  return { default: props => { drawn.blocks.push(props.children); return <ReactMarkdown {...props} /> } }
})

let still
beforeEach(() => {
  still = true
  drawn.messages = 0
  drawn.blocks = []
  window.matchMedia = query => ({
    matches: query.includes('reduced-motion') ? still : true, media: query, addEventListener: () => {}, removeEventListener: () => {},
  })
})
afterEach(() => { vi.unstubAllGlobals(); delete window.matchMedia })

function app() {
  render(
    <PrivacyProvider>
      <ToastProvider>
        <ChatProvider>
          <MemoryRouter initialEntries={['/ask']}>
            <Routes><Route path="/ask/:id?" element={<Ask />} /></Routes>
          </MemoryRouter>
        </ChatProvider>
      </ToastProvider>
    </PrivacyProvider>,
  )
}

const log = () => screen.getByTestId('chat-log')
const ask = async text => userEvent.type(await screen.findByRole('textbox', { name: 'Your message' }), `${text}{Enter}`)
const sized = (el, height, client) => {
  Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => height() })
  Object.defineProperty(el, 'clientHeight', { configurable: true, get: () => client })
}

describe('words arriving', () => {
  it('redraw neither the conversation nor a finished block', async () => {
    const server = chatServer()
    app()
    await ask('First')
    await server.turns[0].done({ text: 'An answer.' })
    await ask('Second')
    const turn = server.turns[1]
    await turn.send('text', { delta: 'One paragraph.\n\nTwo' })
    const messages = drawn.messages
    drawn.blocks = []
    await turn.send('text', { delta: ' more' })
    await turn.send('text', { delta: ' and more.' })
    expect(log().textContent).toContain('Two more and more.')
    expect(drawn.messages).toBe(messages)
    expect(drawn.blocks).toEqual(['Two more', 'Two more and more.'])
  })

  it('come at a steady pace where motion is wanted', async () => {
    still = false
    const server = chatServer()
    app()
    await ask('Hi')
    const words = 'word '.repeat(200)
    await server.turns[0].send('text', { delta: words })
    expect(log().textContent).not.toContain(words.trim())
    await waitFor(() => expect(log().textContent).toContain(words.trim()), { timeout: 3000 })
  })

  it('stops following when the person scrolls up, and offers the way back', async () => {
    const server = chatServer()
    app()
    await ask('Hi')
    const el = log()
    let height = 1000
    sized(el, () => height, 400)
    await server.turns[0].send('text', { delta: 'a' })
    expect(el.scrollTop).toBe(1000)
    fireEvent.scroll(el)
    expect(screen.queryByRole('button', { name: 'Jump to latest' })).toBeNull()
    el.scrollTop = 590
    fireEvent.scroll(el)
    height = 1400
    await server.turns[0].send('text', { delta: 'b' })
    expect(el.scrollTop).toBe(590)
    await userEvent.click(screen.getByRole('button', { name: 'Jump to latest' }))
    expect(el.scrollTop).toBe(1400)
    expect(screen.queryByRole('button', { name: 'Jump to latest' })).toBeNull()
  })

  it('says it is thinking, then what it is doing, then that it is taking long', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const server = chatServer()
      app()
      await ask('Hi')
      expect(within(log()).getByText('Thinking')).toBeInTheDocument()
      await server.turns[0].send('step', { id: '1', label: 'Looking at October 2026', state: 'started' })
      expect(within(log()).getByText('Looking at October 2026')).toBeInTheDocument()
      expect(within(log()).queryByText(/longer than usual/)).toBeNull()
      await act(async () => { await vi.advanceTimersByTimeAsync(21000) })
      expect(within(log()).getByText('This is taking longer than usual. You can wait, or stop and ask again.')).toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })
})
