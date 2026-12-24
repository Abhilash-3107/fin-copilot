import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Route, Routes } from 'react-router-dom'
import { MemoryRouter } from '../../test/router.jsx'
import { chatServer } from '../../test/chatServer.js'
import { ApprovalsProvider } from '../../contexts/ApprovalsContext.jsx'
import { ChatProvider } from '../../contexts/ChatContext.jsx'
import { ToastProvider } from '../../contexts/ToastContext.jsx'
import Ask from '../../pages/Ask.jsx'
import { PrivacyProvider } from '../../contexts/PrivacyContext.jsx'
import { DevModeContext } from '../../contexts/DevModeContext.jsx'
import Message from './Message.jsx'
import { ConversationTrace } from './AnswerTrace.jsx'

beforeEach(() => {
  localStorage.clear()
  window.matchMedia = query => ({ matches: false, media: query, addEventListener: () => {}, removeEventListener: () => {} })
})
afterEach(() => { vi.unstubAllGlobals(); delete window.matchMedia })

const call = more => ({
  kind: 'model', input: 4000, cached: 3000, output: 30, reasoning: null, first_s: 0.4, seconds: 1.2, ended: 'tools',
  parts: { instructions: 1000, tools: 2500, earlier: 0, question: 500, results: 0 }, ...more,
})
const tool = more => ({
  kind: 'tool', name: 'search_payments', arguments: { filter: { text: '<img src=x> 4500' } }, seconds: 0.02, tokens: 310,
  rows: 14, error: null, ...more,
})
const trace = (more = {}) => ({
  window: 128000, hidden: false,
  steps: [call(), tool(), call({
    input: 5412, cached: 4344, output: 33, ended: 'answered', seconds: 1.3,
    parts: { instructions: 1000, tools: 2500, earlier: 0, question: 500, results: 1412 },
  })],
  sent: {
    tools: ['get_overview', 'search_payments'],
    messages: [
      { role: 'system', content: 'You help.' },
      { role: 'user', content: 'Food in 2026?' },
      { role: 'assistant', content: '', calls: [{ name: 'search_payments', arguments: { filter: {} } }] },
      { role: 'tool', content: '{"total":8404}', tool: 'search_payments' },
    ],
  },
  ...more,
})
const answer = (more, id = 'a1') => ({
  id, role: 'assistant', text: 'You spent a lot.', figures: [], steps: [], blocks: [], stopped: null, ...more,
})

function draw(node, { devMode = true, hidden = false } = {}) {
  if (hidden) localStorage.setItem('fc_privacy_hidden', '1')
  return render(
    <MemoryRouter>
      <PrivacyProvider>
        <DevModeContext.Provider value={{ devMode, setDevMode: () => {} }}>{node}</DevModeContext.Provider>
      </PrivacyProvider>
    </MemoryRouter>,
  )
}

const line = () => screen.getByText('What this answer used:', { exact: false }).closest('summary')

describe('what an answer used', () => {
  it('is one folded line of totals', () => {
    draw(<Message message={answer({ trace: trace() })} />)
    expect(line()).toHaveTextContent('Input 9,412 tokens, 78% cached. Output 63. 2 model calls, 2.5 s.')
    expect(line().closest('details')).not.toHaveAttribute('open')
    expect(line().closest('[data-print-hide]')).not.toBeNull()
  })

  it('is not there with developer mode off, or with nothing recorded', () => {
    const { container, unmount } = draw(<Message message={answer({ trace: trace() })} />, { devMode: false })
    expect(container.querySelector('details')).toBeNull()
    unmount()
    expect(draw(<Message message={answer({})} />).container.querySelector('details')).toBeNull()
  })

  it('never takes an unknown cached count for none', () => {
    draw(<Message message={answer({ trace: trace({ steps: [call(), call({ cached: null })] }) })} />)
    expect(line()).toHaveTextContent('Input 8,000 tokens, cached not reported.')
    expect(line()).not.toHaveTextContent('%')
  })

  it('says so when a call reported no tokens', () => {
    const silent = call({ input: null, cached: null, output: null, ended: 'failed' })
    const { unmount } = draw(<Message message={answer({ trace: trace({ steps: [silent] }) })} />)
    expect(line()).toHaveTextContent('Input tokens not reported. Output not reported. 1 model call, 1.2 s.')
    expect(screen.getByText(/about 4,000 tokens, as estimated/i)).toBeInTheDocument()
    unmount()
    draw(<Message message={answer({ trace: trace({ steps: [call(), silent] }) })} />)
    expect(line()).toHaveTextContent('1 call reported no tokens.')
  })

  it('unfolds into the context, the steps and what was sent, in that order', async () => {
    draw(<Message message={answer({ trace: trace() })} />)
    await userEvent.click(line())
    const headings = screen.getAllByRole('heading', { level: 4 }).map(h => h.textContent)
    expect(headings).toEqual(['Context', 'Steps'])
    expect(screen.getByText('5,412 of 128,000 tokens (4%) in the last call.')).toBeInTheDocument()
    const parts = screen.getByRole('list', { name: 'What the input was made of, estimated' })
    expect(parts).toHaveTextContent('Tool results about 1,412')
    expect(parts).not.toHaveTextContent('Earlier')
    const steps = within(screen.getByRole('list', { name: 'Steps' })).getAllByRole('listitem')
    expect(steps).toHaveLength(3)
    expect(steps[0]).toHaveTextContent('Model call 1: input 4,000, cached 3,000, output 30. 1.2 s, first piece after 0.4 s. Asked for tools.')
    expect(steps[1]).toHaveTextContent('search_payments: 0.02 s, 14 rows, about 310 tokens of result.')
    expect(steps[2]).toHaveTextContent('Model call 2')
    await userEvent.click(screen.getByText('What was sent'))
    expect(screen.getByText('2 tools described: get_overview, search_payments.')).toBeInTheDocument()
    expect(screen.getByRole('group', { name: 'Message 4, tool result, search_payments' })).toHaveTextContent('{"total":8404}')
    expect(screen.queryByText(/hidden from this model/)).toBeNull()
  })

  it('shows a failed tool, the reasoning when given, and ledger text as text', async () => {
    const steps = [call({ reasoning: 12 }), tool({ error: 'No such category.', rows: null })]
    const { container } = draw(<Message message={answer({ trace: trace({ steps, hidden: true, window: null }) })} />)
    await userEvent.click(line())
    expect(screen.getByText(/reasoning 12/)).toBeInTheDocument()
    expect(screen.getByText('Did not work: No such category.')).toBeInTheDocument()
    expect(screen.getByRole('group', { name: 'Arguments of search_payments' })).toHaveTextContent('<img src=x> 4500')
    expect(container.querySelector('img')).toBeNull()
    expect(screen.getByText('4,000 tokens in the last call.')).toBeInTheDocument()
    await userEvent.click(screen.getByText('What was sent'))
    expect(screen.getByText(/Amounts were hidden from this model/)).toBeInTheDocument()
  })

  it('dots every digit of arguments and messages with amounts hidden, and keeps the counts', async () => {
    draw(<Message message={answer({ trace: trace() })} />, { hidden: true })
    expect(line()).toHaveTextContent('Input 9,412 tokens')
    await userEvent.click(line())
    await userEvent.click(screen.getByText('What was sent'))
    for (const box of document.querySelectorAll('pre')) expect(box.textContent).not.toMatch(/\d/)
    expect(screen.getByRole('group', { name: 'Arguments of search_payments' })).toHaveTextContent('••••')
  })

  it('adds up the conversation', () => {
    draw(<ConversationTrace messages={[
      answer({ trace: trace() }), { id: 'u', role: 'user', text: 'and?' }, answer({ trace: trace() }, 'a2'), answer({}, 'a3'),
    ]} />)
    expect(screen.getByText(/This conversation:/)).toHaveTextContent(
      'This conversation: input 18,824 tokens, 78% cached. Output 126. 4 model calls, 5.0 s. Recorded for 2 of 3 answers.')
  })

  it('reads a conversation again when developer mode is switched on', async () => {
    const stored = { c1: { id: 'c1', title: 'Food', mode: 'ask', messages: [answer({})] } }
    chatServer({ stored })
    const app = devMode => (
      <PrivacyProvider>
        <ToastProvider>
          <DevModeContext.Provider value={{ devMode, setDevMode: () => {} }}>
            <ApprovalsProvider>
              <ChatProvider>
                <MemoryRouter initialEntries={['/ask/c1']}>
                  <Routes><Route path="/ask/:id?" element={<Ask />} /></Routes>
                </MemoryRouter>
              </ChatProvider>
            </ApprovalsProvider>
          </DevModeContext.Provider>
        </ToastProvider>
      </PrivacyProvider>
    )
    const { rerender } = render(app(false))
    await screen.findByText('You spent a lot.')
    // What the server sends from now on, with developer mode on.
    stored.c1 = { ...stored.c1, messages: [answer({ trace: trace() })] }
    await act(async () => { rerender(app(true)) })
    expect(await screen.findByText(/This conversation:/)).toBeInTheDocument()
    expect(line()).toHaveTextContent('Input 9,412 tokens')
  })
})
