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
import ContextButton from './ContextPanel.jsx'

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
  kind: 'tool', ran: true, name: 'search_payments', arguments: { filter: { text: '<img src=x> 4500' } }, seconds: 0.02, tokens: 310,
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

const question = { id: 'u', role: 'user', text: 'Food in 2026?' }
const panel = () => screen.getByRole('dialog', { name: 'Context' })
const button = () => screen.getByRole('button', { name: /^Context/ })
const open = async (messages, options) => {
  const view = draw(<ContextButton threadKey="c1" messages={messages} />, options)
  await userEvent.click(button())
  return view
}
// A <details> says that it opened a moment after the click, and only then are the messages drawn.
const openSent = async () => {
  await userEvent.click(within(panel()).getByText('What was sent'))
  await within(panel()).findAllByRole('group', { name: /^Message/ })
}
const rows = () => within(within(panel()).getByRole('table')).getAllByRole('row').slice(1)

describe('the context button', () => {
  it('is not there with developer mode off', () => {
    const { container } = draw(<ContextButton threadKey="c1" messages={[answer({ trace: trace() })]} />, { devMode: false })
    expect(container).toBeEmptyDOMElement()
  })

  it('says the size of the last call, and opens what was sent with it', async () => {
    await open([question, answer({ trace: trace() }), question, answer({}, 'a2')])
    expect(button()).toHaveTextContent('5.4k')
    expect(button()).toHaveAccessibleName('Context: 5,412 tokens')
    expect(panel()).toHaveFocus()
    expect(panel()).toHaveTextContent('5,412 tokens sent for the last answer, 4% of what fits')
    expect(panel()).toHaveTextContent('80% cached: the first 4,344 tokens were already known to the model')
    const parts = within(panel()).getByRole('list', { name: 'What the input is made of, estimated' })
    expect(parts).toHaveTextContent('What was looked up1,412')
    expect(parts).not.toHaveTextContent('Earlier')
    expect(within(panel()).getByRole('heading', { name: /^Last answer, 2\.5 s ?, first words after 1\.6 s$/ })).toBeInTheDocument()
    const [first, second, third] = rows()
    expect(first).toHaveTextContent('Model call 14,0003,000301.2 s')
    expect(second).toHaveTextContent('search_payments')
    expect(second).toHaveTextContent('14 rows')
    expect(second).toHaveTextContent('<img src=x> 4500')
    expect(third).toHaveTextContent('Model call 25,4124,344')
    expect(document.querySelector('img')).toBeNull()
    expect(document.querySelectorAll('pre')).toHaveLength(0)
    await openSent()
    expect(within(panel()).getByText('2 tools described: get_overview, search_payments.')).toBeInTheDocument()
    expect(within(panel()).getByRole('group', { name: 'Message 4, result of search_payments' })).toHaveTextContent('{"total":8404}')
    await userEvent.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(button()).toHaveFocus()
  })

  it('never takes an unknown count for none', async () => {
    const silent = call({ input: null, cached: null, output: null, ended: 'failed' })
    await open([answer({ trace: trace({ steps: [silent], window: null }) })])
    expect(button()).toHaveTextContent('4.0k')
    expect(panel()).toHaveTextContent('About 4,000 tokens sent for the last answer, as estimated here')
    expect(panel()).toHaveTextContent('Cached not reported')
    expect(panel()).not.toHaveTextContent('%')
    expect(rows()[0]).toHaveTextContent('Failed.')
    expect(rows()[0]).toHaveTextContent('not reported')
  })

  it('says a share under one percent, and nothing cached, as that', async () => {
    await open([answer({ trace: trace({ steps: [call({ input: 500, cached: 0, ended: 'answered' })] }) })])
    expect(panel()).toHaveTextContent('under 1% of what fits')
    expect(panel()).toHaveTextContent('Nothing was cached')
  })

  it('lists a failed tool, one not run, the reasoning and what the model was hidden from', async () => {
    const steps = [
      call({ reasoning: 12, ended: 'empty' }), tool({ error: 'No such category.', rows: null }),
      tool({ ran: false, seconds: null, rows: null, error: 'Not run.' }),
    ]
    await open([answer({ trace: trace({ steps, hidden: true, grammar: true }) })])
    expect(rows()[0]).toHaveTextContent('Replied with nothing. Reasoning 12.')
    expect(rows()[1]).toHaveTextContent('Did not work: No such category.')
    expect(rows()[2]).toHaveTextContent('Not run.')
    expect(rows()[2]).not.toHaveTextContent('Did not work')
    expect(panel()).toHaveTextContent('Arguments are shown with your real amounts. The model wrote names such as AMOUNT_1.')
    await openSent()
    expect(panel()).toHaveTextContent('What you typed was sent as you typed it.')
    expect(panel()).toHaveTextContent('This model has no tool calls of its own.')
  })

  it('dots every digit of arguments, errors and messages with amounts hidden, and keeps the counts', async () => {
    await open([answer({ trace: trace({ steps: [call(), tool({ arguments: 'a\u202E 4500', error: 'No category called 4500.' })] }) })], { hidden: true })
    expect(panel()).toHaveTextContent('4,000 tokens sent')
    await openSent()
    for (const box of panel().querySelectorAll('pre')) expect(box.textContent).not.toMatch(/\d/)
    expect(panel()).not.toHaveTextContent('4500')
    expect(panel()).toHaveTextContent('a ••••')
    expect(panel()).toHaveTextContent('No category called ••••.')
  })

  it('says why there is nothing to show', async () => {
    const { unmount } = await open([])
    expect(panel()).toHaveTextContent('Nothing has been sent in this chat yet.')
    unmount()
    await open([question, answer({})])
    expect(panel()).toHaveTextContent('Nothing was recorded for this chat. Answers are recorded while developer mode is on.')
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
    expect(screen.queryByRole('button', { name: /^Context/ })).toBeNull()
    // What the server sends from now on, with developer mode on.
    stored.c1 = { ...stored.c1, messages: [answer({ trace: trace() })] }
    await act(async () => { rerender(app(true)) })
    expect(await screen.findByRole('button', { name: 'Context: 5,412 tokens' })).toBeInTheDocument()
  })
})
