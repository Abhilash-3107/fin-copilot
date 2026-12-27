import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, within, waitFor, act } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from '../test/router.jsx'
import { chatServer, READY } from '../test/chatServer.js'
import { PrivacyProvider } from '../contexts/PrivacyContext.jsx'
import { ToastProvider } from '../contexts/ToastContext.jsx'
import { ChatProvider, CHECK_POLL_MS } from '../contexts/ChatContext.jsx'
import AskSettings from './AskSettings.jsx'

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers() })

const CHECK = {
  right: 23, total: 24, needed: 21, serious: 0, passed: true, checked_at: '2026-12-24T10:00:00Z',
  missed: [{ question: 'How much on food?', answer: 'About ₹8,000.', why: 'The figure is ₹8,054.', serious: false }],
}

const show = () => render(
  <PrivacyProvider><ToastProvider><ChatProvider><MemoryRouter><AskSettings /></MemoryRouter></ChatProvider></ToastProvider></PrivacyProvider>,
)
const section = () => screen.findByRole('region', { name: 'Ask Solon' })

describe('Ask Solon in Settings', () => {
  it('says why it cannot be used with no model, and where to choose one', async () => {
    chatServer({ status: { ...READY, state: 'no_model', reason: 'No AI model is set up.', model: null, hosted: false, host: null } })
    show()
    const el = await section()
    expect(await within(el).findByRole('link', { name: 'Add a model to use Solon' })).toHaveAttribute('href', '/settings/categorising')
    expect(within(el).queryByRole('button', { name: /Check/ })).toBeNull()
  })

  it('offers to hide amounts only from a model somewhere else', async () => {
    chatServer({ status: { ...READY, hosted: false, host: null, hide_amounts: false } })
    show()
    const el = await section()
    expect(await within(el).findByRole('switch', { name: 'Save conversations' })).toBeInTheDocument()
    expect(within(el).queryByRole('switch', { name: /Hide amounts/ })).toBeNull()
  })

  it('keeps the keyboard on the check as its buttons change', async () => {
    const server = chatServer({ status: { ...READY, state: 'not_checked', reason: 'Not checked.' } })
    show()
    const el = await section()
    await userEvent.click(await within(el).findByRole('button', { name: 'Check this model' }))
    await waitFor(() => expect(within(el).getByRole('button', { name: 'Stop' })).toHaveFocus())
    await userEvent.click(within(el).getByRole('button', { name: 'Stop' }))
    await waitFor(() => expect(within(el).getByRole('button', { name: 'Check this model' })).toHaveFocus())
    expect(server.sent('DELETE /chat/check')).toHaveLength(1)
  })

  it('offers the check, says what it does and what it costs, and follows it', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    const server = chatServer({ status: { ...READY, state: 'not_checked', reason: 'This model has not been checked.' } })
    show()
    const el = await section()
    expect(await within(el).findByText('This model has not been checked.')).toBeInTheDocument()
    expect(el).toHaveTextContent('GPT-6 Luna, online at api.openai.com')
    expect(el).toHaveTextContent('24 questions about made-up transactions, none of yours.')
    expect(el).toHaveTextContent('Your provider charges a small amount for this, usually a few cents.')
    await user.click(within(el).getByRole('button', { name: 'Check this model' }))
    expect(server.sent('POST /chat/check')).toHaveLength(1)
    const bar = await within(el).findByRole('progressbar', { name: 'Checking this model' })
    expect(bar).toHaveAttribute('aria-valuemax', '24')
    server.status = { ...server.status, progress: { done: 7, total: 24 } }
    await act(async () => { await vi.advanceTimersByTimeAsync(CHECK_POLL_MS) })
    expect(el).toHaveTextContent('7 of 24 questions')
    expect(bar).toHaveAttribute('aria-valuenow', '7')
    server.status = { ...READY, check: CHECK }
    await act(async () => { await vi.advanceTimersByTimeAsync(CHECK_POLL_MS) })
    expect(within(el).queryByRole('progressbar')).toBeNull()
    expect(el).toHaveTextContent('Ready to use')
    expect(el).toHaveTextContent('23 of 24 right, 21 needed')
  })

  it('stops a running check', async () => {
    const server = chatServer({ status: { ...READY, state: 'checking', reason: 'Being checked.', progress: { done: 3, total: 24 } } })
    show()
    await userEvent.click(await within(await section()).findByRole('button', { name: 'Stop' }))
    expect(server.sent('DELETE /chat/check')).toHaveLength(1)
    expect(await screen.findByRole('button', { name: 'Check this model' })).toBeInTheDocument()
  })

  it('does not speak of a cost for a model on this computer', async () => {
    chatServer({ status: { ...READY, state: 'not_checked', reason: 'x', model: 'qwen3.5:4b', hosted: false, host: null } })
    show()
    const el = await section()
    await within(el).findByRole('button', { name: 'Check this model' })
    expect(el).toHaveTextContent('Qwen 3.5 4B, on this computer')
    expect(el).not.toHaveTextContent('charges')
  })

  it('folds the missed questions, and names a model that passed when this one did not', async () => {
    chatServer({ status: {
      ...READY, state: 'not_passed', reason: 'This model did not pass the check.', model: 'qwen3.5:4b', hosted: false, host: null,
      check: { ...CHECK, right: 18, serious: 1, passed: false, missed: [{ ...CHECK.missed[0], serious: true }] },
    } })
    show()
    const el = await section()
    await within(el).findByText('18 of 24 right, 21 needed')
    expect(el).toHaveTextContent('1 serious mistake')
    expect(el).toHaveTextContent('GPT-6 Luna passed this check.')
    expect(el).not.toHaveTextContent(/offline/i)
    const missed = el.querySelector('details')
    expect(missed.open).toBe(false)
    expect(missed).toHaveTextContent('1 question it missed')
    expect(missed).toHaveTextContent('How much on food?')
    expect(missed).toHaveTextContent('About ₹8,000.')
    expect(missed).toHaveTextContent('The figure is ₹8,054.')
    expect(within(el).getByRole('button', { name: 'Check again' })).toBeInTheDocument()
  })

  it('hides amounts in the missed questions too', async () => {
    localStorage.setItem('fc_privacy_hidden', '1')
    chatServer({ status: { ...READY, check: CHECK } })
    show()
    const el = await section()
    await within(el).findByText('23 of 24 right, 21 needed')
    for (const node of el.querySelectorAll('[data-privacy-mask]')) node.remove()
    expect(el).not.toHaveTextContent(/8,0/)
  })

  it('takes direction marks out of a missed question', async () => {
    chatServer({ status: { ...READY, check: { ...CHECK, missed: [{ ...CHECK.missed[0], question: 'How \u202emuch?' }] } } })
    show()
    expect((await section()).textContent).toContain('How much?')
  })

  it('keeps the answer to a change over an older status still on its way', async () => {
    const server = chatServer()
    show()
    const save = await screen.findByRole('switch', { name: 'Save conversations' })
    const answer = globalThis.fetch
    let late
    vi.stubGlobal('fetch', vi.fn((url, options) => (url === '/api/chat/status'
      ? new Promise(resolve => { late = () => resolve(new Response(JSON.stringify(READY), { headers: { 'Content-Type': 'application/json' } })) })
      : answer(url, options))))
    act(() => { window.dispatchEvent(new Event('focus')) })
    await userEvent.click(save)
    await waitFor(() => expect(save).not.toBeChecked())
    await act(async () => { late(); await new Promise(r => setTimeout(r, 0)) })
    expect(save).not.toBeChecked()
    expect(server.status.save).toBe(false)
  })

  it('saves both switches', async () => {
    const server = chatServer()
    show()
    const hide = await screen.findByRole('switch', { name: 'Hide amounts from an online model' })
    expect(hide).toBeChecked()
    await userEvent.click(hide)
    await waitFor(() => expect(hide).not.toBeChecked())
    await userEvent.click(screen.getByRole('switch', { name: 'Save conversations' }))
    await waitFor(() => expect(server.sent('PUT /chat/settings').map(c => c.body)).toEqual([{ hide_amounts: false }, { save: false }]))
  })

  it('has the switch for a model that only answers, which the app holds', async () => {
    localStorage.clear()
    const server = chatServer()
    show()
    const only = await screen.findByRole('switch', { name: 'Only answers' })
    expect(only).not.toBeChecked()
    await userEvent.click(only)
    await waitFor(() => expect(only).toBeChecked())
    await userEvent.click(only)
    await waitFor(() => expect(only).not.toBeChecked())
    expect(server.sent('PUT /chat/settings').map(c => c.body)).toEqual([{ only_answers: true }, { only_answers: false }])
    expect(localStorage.getItem('fc-chat-mode')).toBeNull()
    expect(screen.queryByText(/Remembered in this browser/)).toBeNull()
  })

  it('deletes all conversations only once confirmed', async () => {
    const server = chatServer()
    show()
    await userEvent.click(await screen.findByRole('button', { name: 'Delete all conversations' }))
    const dialog = screen.getByRole('dialog', { name: 'Delete all conversations?' })
    expect(server.sent('DELETE /chat/conversations')).toHaveLength(0)
    expect(dialog).toHaveTextContent('Restore points made before keep a copy.')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Delete all' }))
    await waitFor(() => expect(server.sent('DELETE /chat/conversations')).toHaveLength(1))
    expect(await screen.findByText('All conversations deleted')).toBeInTheDocument()
  })

  it('says it could not load, and tries again', async () => {
    let fail = true
    vi.stubGlobal('fetch', vi.fn(async () => (fail
      ? new Response('{}', { status: 500 })
      : new Response(JSON.stringify(READY), { headers: { 'Content-Type': 'application/json' } }))))
    show()
    const retry = await screen.findByRole('button', { name: 'Retry' })
    fail = false
    await userEvent.click(retry)
    expect(await screen.findByRole('switch', { name: 'Save conversations' })).toBeInTheDocument()
  })
})
