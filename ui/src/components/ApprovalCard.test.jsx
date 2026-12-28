import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, within, waitFor, act, fireEvent } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const { mockApi, toast } = vi.hoisted(() => ({ mockApi: { get: vi.fn(), post: vi.fn() }, toast: vi.fn() }))
vi.mock('../lib/api.js', () => ({ api: mockApi, ApiError: class extends Error {} }))
vi.mock('../contexts/ToastContext.jsx', () => ({ ToastProvider: ({ children }) => children, useToast: () => toast }))

import ApprovalCard from './ApprovalCard.jsx'
import { ApprovalsProvider, POLL_MS } from '../contexts/ApprovalsContext.jsx'
import { PrivacyProvider } from '../contexts/PrivacyContext.jsx'

const item = (id, extra = {}) => ({
  id, summary: `Change ${id}`, actor: 'Codex', origin: 'mcp', conversation_id: null, tier: 'change',
  expires_at: '2099-01-01 00:00:00', consequence: null, can_always: false, can_leave_out: false, count: 1, ...extra,
})

let waiting, mode
const asked = path => mockApi.get.mock.calls.filter(c => c[0] === path).length
beforeEach(() => {
  vi.clearAllMocks()
  localStorage.clear()
  document.title = 'This month - Unomic'
  waiting = []
  mode = 'change'
  mockApi.get.mockImplementation(path => {
    if (path === '/assistant') return Promise.resolve({ mode, available: true })
    if (path === '/changes/waiting') return Promise.resolve([...waiting])
    const id = path.split('/')[2]
    return Promise.resolve({ ...item(id), status: 'pending', can_undo: false, rows: [], more: 0 })
  })
})
afterEach(() => vi.useRealTimers())

const show = () => render(
  <PrivacyProvider><ApprovalsProvider><input aria-label="Typing here" /><ApprovalCard floating /></ApprovalsProvider></PrivacyProvider>,
)
const tick = () => act(async () => { await vi.advanceTimersByTimeAsync(POLL_MS) })
const card = () => screen.queryByRole('region', { name: 'Waiting for your approval' })

describe('asking what waits', () => {
  it('asks every three seconds while an assistant may ask for changes', async () => {
    vi.useFakeTimers()
    show()
    await tick()
    const before = asked('/changes/waiting')
    waiting = [item('a')]
    await tick()
    expect(asked('/changes/waiting')).toBe(before + 1)
    expect(card()).toHaveTextContent('Change a')
  })

  it.each(['off', 'read'])('asks only once when access is %s, and again on focus', async value => {
    vi.useFakeTimers()
    mode = value
    show()
    await tick()
    await tick()
    expect(asked('/changes/waiting')).toBe(1)
    waiting = [item('a')]
    await act(async () => { window.dispatchEvent(new Event('focus')) })
    expect(asked('/changes/waiting')).toBe(2)
    expect(card()).toHaveTextContent('Change a')
  })

  it('counts what waits in the tab title, whatever screen names it', async () => {
    waiting = [item('a'), item('b')]
    show()
    await waitFor(() => expect(document.title).toBe('(2) This month - Unomic'))
    document.title = 'Transactions - Unomic'
    await waitFor(() => expect(document.title).toBe('(2) Transactions - Unomic'))
    waiting = []
    await act(async () => { window.dispatchEvent(new Event('focus')) })
    expect(document.title).toBe('Transactions - Unomic')
  })
})

describe('the card', () => {
  it('takes no focus, announces itself, and says how many wait', async () => {
    show()
    const box = screen.getByRole('textbox')
    box.focus()
    waiting = [item('a'), item('b'), item('c')]
    await act(async () => { window.dispatchEvent(new Event('focus')) })
    await waitFor(() => expect(card()).toHaveTextContent('1 of 3'))
    expect(box).toHaveFocus()
    expect(card()).toHaveTextContent('Codex is waiting for you')
    expect(screen.getByTestId('approval-announcement')).toHaveAttribute('aria-live', 'polite')
    expect(screen.getByTestId('approval-announcement')).toHaveTextContent('Codex is waiting for you: Change a')
    expect(within(card()).queryByRole('button', { name: /Approve|Decline/ })).toBeNull()
  })

  it('collapses to a count that stays', async () => {
    waiting = [item('a')]
    show()
    await userEvent.click(await screen.findByRole('button', { name: 'Not now' }))
    const small = screen.getByRole('button', { name: '1 waiting for you' })
    expect(screen.queryByText('Change a', { selector: 'p' })).toBeNull()
    waiting = [item('a'), item('b')]
    await act(async () => { window.dispatchEvent(new Event('focus')) })
    expect(small).toHaveTextContent('2 waiting for you')
    await userEvent.click(small)
    expect(screen.getByRole('button', { name: 'Review' })).toBeInTheDocument()
  })

  it('opens the one it showed, and stays on it when the queue changes', async () => {
    waiting = [item('a'), item('b')]
    show()
    await userEvent.click(await screen.findByRole('button', { name: 'Review' }))
    const dialog = screen.getByRole('dialog', { name: 'Waiting for you' })
    expect(await within(dialog).findByText('Change a')).toBeInTheDocument()
    waiting = [item('c')]
    await act(async () => { window.dispatchEvent(new Event('focus')) })
    expect(within(screen.getByRole('dialog')).getByText('Change a')).toBeInTheDocument()
    expect(within(screen.getByRole('dialog')).queryByText('Change c')).toBeNull()
  })

  it('takes the buttons away when the open request was decided elsewhere', async () => {
    waiting = [item('a')]
    show()
    await userEvent.click(await screen.findByRole('button', { name: 'Review' }))
    await screen.findByRole('button', { name: 'Approve' })
    mockApi.get.mockImplementation(path => {
      if (path === '/assistant') return Promise.resolve({ mode })
      if (path === '/changes/waiting') return Promise.resolve([])
      return Promise.resolve({ ...item('a'), status: 'cancelled', can_undo: false, rows: [], more: 0 })
    })
    await act(async () => { window.dispatchEvent(new Event('focus')) })
    expect(await screen.findByText('This request was declined or could not be done.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull()
    expect(card()).toBeNull()
  })

  it('hides amounts in the sentence', async () => {
    localStorage.setItem('fc_privacy_hidden', '1')
    waiting = [item('a', { summary: 'Small payments up to ₹500' })]
    show()
    await screen.findByRole('button', { name: 'Review' })
    expect(document.body.textContent).not.toContain('₹500')
  })
})

describe("on Solon's full screen", () => {
  const room = () => document.documentElement.style.getPropertyValue('--approval-room')
  // The widths of the page, of what stands in the message box's place, and of the button.
  async function beside({ page, column = 720, button = 130 }) {
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function () {
      return { width: this.id === 'main' ? page : column, right: this.id === 'main' ? page : 0 }
    })
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(button)
    vi.spyOn(document.documentElement, 'clientWidth', 'get').mockReturnValue(page)
    document.documentElement.style.fontSize = '16px'
    waiting = [item('a')]
    render(
      <PrivacyProvider><ApprovalsProvider>
        <main id="main"><section data-consent /></main><ApprovalCard floating chat />
      </ApprovalsProvider></PrivacyProvider>,
    )
    await screen.findByRole('button', { name: /^(1 waiting for you|Review)$/ })
  }
  afterEach(() => { vi.restoreAllMocks(); document.documentElement.style.fontSize = '' })

  it('shows the card where it fits beside the column, and keeps no room', async () => {
    await beside({ page: 1600 })
    expect(card()).toHaveTextContent('Change a')
    expect(room()).toBe('0px')
  })

  it('shows the small button where only that fits, which opens the request itself', async () => {
    await beside({ page: 1240 })
    expect(card()).toBeNull()
    expect(room()).toBe('0px')
    expect(document.body).toHaveFocus()
    await userEvent.click(screen.getByRole('button', { name: '1 waiting for you' }))
    const dialog = screen.getByRole('dialog', { name: 'Waiting for you' })
    expect(await within(dialog).findByText('Change a')).toBeInTheDocument()
    await userEvent.click(within(dialog).getByRole('button', { name: 'Close' }))
    expect(screen.getByRole('button', { name: '1 waiting for you' })).toHaveFocus()
  })

  it('keeps room for the small button where not even that fits', async () => {
    await beside({ page: 900 })
    expect(card()).toBeNull()
    expect(room()).toBe('')
    expect(document.documentElement.style.getPropertyValue('--approval-space')).not.toBe('')
  })
})

describe('asking, when things go wrong', () => {
  const focus = () => act(async () => { window.dispatchEvent(new Event('focus')) })

  it('does not pile up questions, and gives up on one that never answers', async () => {
    vi.useFakeTimers()
    show()
    await tick()
    mockApi.get.mockImplementation(path => (path === '/assistant' ? Promise.resolve({ mode }) : new Promise(() => {})))
    const before = asked('/changes/waiting')
    await tick()
    await tick()
    await tick()
    expect(asked('/changes/waiting')).toBe(before + 1)
    await tick()
    await tick()
    expect(asked('/changes/waiting')).toBe(before + 2)
  })

  it('takes only the latest answer', async () => {
    waiting = [item('a')]
    show()
    await screen.findByRole('button', { name: 'Review' })
    const answers = []
    mockApi.get.mockImplementation(path => (path === '/assistant' ? Promise.resolve({ mode }) : new Promise(r => answers.push(r))))
    await focus()
    await focus()
    await act(async () => answers[1]([item('new')]))
    await act(async () => answers[0]([item('old')]))
    expect(card()).toHaveTextContent('Change new')
  })

  it('keeps what it had when a question fails', async () => {
    waiting = [item('a')]
    show()
    await screen.findByRole('button', { name: 'Review' })
    mockApi.get.mockRejectedValue(new TypeError('Failed to fetch'))
    await focus()
    expect(card()).toHaveTextContent('Change a')
  })

  it('publishes the room it takes', async () => {
    waiting = [item('a')]
    show()
    await screen.findByRole('button', { name: 'Review' })
    expect(document.documentElement.style.getPropertyValue('--approval-space')).toBe('16px')
  })

  it('shows and announces the request', async () => {
    waiting = [item('a', { summary: 'Made the group Goa', request: 'Make the group Goa' })]
    show()
    await screen.findByRole('button', { name: 'Review' })
    expect(card()).toHaveTextContent('Make the group Goa')
    expect(screen.getByTestId('approval-announcement')).toHaveTextContent('Make the group Goa')
  })
})

describe('closing while an answer is on its way', () => {
  it('stays for ten seconds, then may close, and says how it ended', async () => {
    let answer
    mockApi.post.mockImplementation(() => new Promise(r => { answer = r }))
    waiting = [item('a')]
    let clock = 0
    vi.spyOn(performance, 'now').mockImplementation(() => (clock += 1000))
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    show()
    await act(async () => {})
    fireEvent.click(screen.getByRole('button', { name: 'Review' }))
    await act(async () => {})
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    const dialog = screen.getByRole('dialog')
    expect(within(dialog).queryByRole('button', { name: 'Close' })).toBeNull()
    fireEvent.keyDown(dialog, { key: 'Escape' })
    fireEvent.mouseDown(dialog)
    fireEvent.click(dialog)
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    await act(async () => { await vi.advanceTimersByTimeAsync(10000) })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    mockApi.get.mockImplementation(() => Promise.resolve({ ...item('a'), status: 'applied', can_undo: true, rows: [] }))
    await act(async () => answer({ id: 'a', status: 'applied' }))
    expect(toast).toHaveBeenCalledWith('Done.', 'success', expect.objectContaining({
      action: expect.objectContaining({ label: 'Undo', changes: ['a'] }),
    }))
    vi.restoreAllMocks()
  })
})

describe('the link to Settings', () => {
  it('closes the dialog, which would be left over the screen it opens', async () => {
    waiting = [item('a')]
    show()
    await userEvent.click(await screen.findByRole('button', { name: 'Review' }))
    await screen.findByRole('dialog')
    await act(async () => { window.dispatchEvent(new HashChangeEvent('hashchange')) })
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})
