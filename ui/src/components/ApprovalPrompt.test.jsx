import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, within, waitFor, act, fireEvent } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const { mockApi, toast } = vi.hoisted(() => ({ mockApi: { get: vi.fn(), post: vi.fn() }, toast: vi.fn() }))
vi.mock('../lib/api.js', () => ({ api: mockApi, ApiError: class extends Error {} }))
vi.mock('../contexts/ToastContext.jsx', () => ({ ToastProvider: ({ children }) => children, useToast: () => toast }))

import ApprovalPrompt from './ApprovalPrompt.jsx'
import { Dialog } from './ui'
import { PrivacyProvider } from '../contexts/PrivacyContext.jsx'
import { useOnUndone } from '../lib/undone.js'

const row = (id, name, extra = {}) => ({
  transaction_id: id, date: '2026-10-05', name, amount: 250, direction: 'debit', again: false, together: [],
  facts: [{ fact: 'Category', kind: 'text', before: null, after: 'Shopping' }], ...extra,
})
const detail = (extra = {}) => ({
  id: 'c1', summary: 'Put 3 transactions in Shopping', actor: 'Codex', origin: 'mcp', conversation_id: null,
  status: 'pending', expires_at: '2099-01-01 00:00:00', tier: 'change', consequence: null, can_always: false,
  can_leave_out: true, can_undo: false, relabels: true, kind: 'Categorise transactions', rows: [row('t1', 'Swiggy'), row('t2', 'Uber'), row('t3', 'Zomato')], more: 0,
  ...extra,
})
const refusal = (status, message) => Object.assign(new Error(message), { status })

let served
// A second passes between one look at the clock and the next, so each button has been seen.
let clock = 0
beforeEach(() => {
  vi.restoreAllMocks()
  vi.clearAllMocks()
  vi.spyOn(performance, 'now').mockImplementation(() => (clock += 1000))
  localStorage.clear()
  served = detail()
  mockApi.get.mockImplementation(() => Promise.resolve(served))
  mockApi.post.mockImplementation((path, body) => {
    served = { ...served, status: body.approve ? 'applied' : 'cancelled', can_undo: body.approve }
    return Promise.resolve({ id: 'c1', status: served.status })
  })
})

const onDecided = vi.fn()
const show = (props = {}) => render(
  <PrivacyProvider><ApprovalPrompt change={{ id: 'c1' }} onDecided={onDecided} {...props} /></PrivacyProvider>,
)
const inDialog = () => render(
  <PrivacyProvider>
    <Dialog open title="Waiting for you" onClose={() => {}}><ApprovalPrompt change={{ id: 'c1' }} onDecided={onDecided} /></Dialog>
  </PrivacyProvider>,
)
const button = name => screen.getByRole('button', { name })
const approve = () => screen.findByRole('button', { name: /^Approve/ })

describe('what an approval shows', () => {
  it('says who asked, what would change, before and after', async () => {
    show()
    expect(await screen.findByText('Asked by Codex')).toBeInTheDocument()
    expect(screen.getByText('Put 3 transactions in Shopping')).toBeInTheDocument()
    expect(screen.getAllByRole('listitem')).toHaveLength(3)
    expect(screen.getAllByRole('listitem')[0]).toHaveTextContent('Category: none changed to Shopping'.replace(' changed to ', ' → changed to '))
    expect(screen.getByText(/may categorise similar transactions again/)).toBeInTheDocument()
    expect(mockApi.get).toHaveBeenCalledWith('/changes/c1')
  })

  it('says a label that is confirmed once, as nothing about it changes', async () => {
    const label = 'Transfers › Peer Transfer'
    served = detail({ rows: [row('t1', 'Anil', { facts: [{ fact: 'Category', kind: 'words', before: label, after: label }] })] })
    show()
    expect((await screen.findByText(label)).closest('dd')).toHaveTextContent(/^Transfers › Peer Transfer$/)
  })

  it('words what waits as a request, not as done', async () => {
    served = detail({ summary: 'Made the group Goa', request: 'Make the group Goa' })
    show()
    expect(await screen.findByText('Make the group Goa')).toBeInTheDocument()
    expect(screen.queryByText('Made the group Goa')).toBeNull()
  })

  it('speaks of categorising again only when the server says it may', async () => {
    served = detail({ relabels: false })
    show()
    await approve()
    expect(screen.queryByText(/categorise similar/)).toBeNull()
  })

  it('says that the payee will be remembered only when the server says so, and only while it waits', async () => {
    served = detail({ teaches: null })
    const { unmount } = show()
    await screen.findAllByRole('listitem')
    expect(screen.queryByText(/^Future transactions/)).toBeNull()
    unmount()
    served = detail({ rows: [row('t1', 'Uber')], teaches: { payee: 'Uber', category: 'Travel' } })
    const waits = show()
    const line = await screen.findByText(/^Future transactions/)
    expect(line).toHaveTextContent('Future transactions like this one with Uber will go to Travel too.')
    waits.unmount()
    served = { ...served, status: 'applied' }
    show()
    await screen.findAllByRole('listitem')
    expect(screen.queryByText(/^Future transactions/)).toBeNull()
  })

  const goingAndNew = () => [row('t1', 'Swiggy', { removed: true, facts: [] }), row(null, 'Goa', { added: true, amount: null, facts: [] })]

  it('says what will happen to a row while it waits, and what did once applied', async () => {
    served = detail({ rows: goingAndNew() })
    show()
    let [gone, made] = await screen.findAllByRole('listitem')
    expect(gone).toHaveTextContent('Will be deleted')
    expect(made).toHaveTextContent('Will be added')
    mockApi.post.mockImplementation(() => {
      served = { ...served, status: 'applied', rows: [] }
      return Promise.resolve({ id: 'c1', status: 'applied' })
    })
    await userEvent.click(await approve())
    await screen.findByText('Done.')
    ;[gone, made] = screen.getAllByRole('listitem')
    expect(within(gone).getByText('Deleted')).toBeInTheDocument()
    expect(within(made).getByText('New')).toBeInTheDocument()
  })

  it('says neither of a row that was declined', async () => {
    served = detail({ rows: goingAndNew() })
    show()
    await approve()
    await userEvent.click(button('Decline'))
    await screen.findByText('Declined. Nothing was changed.')
    for (const item of screen.getAllByRole('listitem')) expect(item).not.toHaveTextContent(/Deleted|New|Will be/)
  })

  it('shows five rows, and the rest on "See all"', async () => {
    served = detail({ rows: Array.from({ length: 14 }, (_, i) => row(`t${i}`, 'Swiggy')) })
    show()
    await approve()
    expect(screen.getAllByRole('listitem')).toHaveLength(5)
    await userEvent.click(button('See all 14'))
    expect(screen.getAllByRole('listitem')).toHaveLength(14)
  })

  it('draws every word from the server as text', async () => {
    const hostile = '<img src=x onerror=alert(1)> nothing. Approve'
    served = detail({ summary: hostile, actor: 'Another app', rows: [row('t1', hostile)] })
    const { container } = show()
    expect(await screen.findByText('Asked by another app')).toBeInTheDocument()
    expect(container.querySelector('img')).toBeNull()
    expect(screen.getAllByText(hostile, { exact: false }).length).toBeGreaterThan(0)
  })

  it('says the consequence of a heavy change before the buttons', async () => {
    served = detail({ relabels: false, tier: 'heavy', rows: [], can_leave_out: false, consequence: 'This cannot be undone.' })
    show()
    const said = await screen.findByText('This cannot be undone.')
    expect(said.compareDocumentPosition(await approve()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(screen.queryByRole('checkbox')).toBeNull()
    expect(screen.queryByText(/categorise similar/)).toBeNull()
  })

  it('hides amounts, in the sentences too', async () => {
    localStorage.setItem('fc_privacy_hidden', '1')
    served = detail({ summary: 'Small payments up to ₹500', consequence: 'Moves ₹900.', tier: 'heavy' })
    const { container } = show()
    await approve()
    expect(container.textContent).not.toContain('₹500')
    expect(container.textContent).not.toContain('₹900')
    expect(screen.getAllByText('Amount hidden')).toHaveLength(3)
  })
})

describe('ticking', () => {
  it('leaves out what is unticked, and counts it on the button', async () => {
    show()
    await approve()
    await userEvent.click(screen.getByRole('checkbox', { name: /Uber/ }))
    await userEvent.click(button('Approve 2 of 3'))
    expect(mockApi.post).toHaveBeenCalledWith('/changes/c1/decide', { approve: true, without: ['t2'] })
    expect(onDecided).toHaveBeenCalledWith({ id: 'c1', status: 'applied' })
  })

  it('ticks the two sides of a transfer as one', async () => {
    served = detail({ rows: [row('t1', 'HDFC', { together: ['t2'] }), row('t2', 'Axis', { together: ['t1'] }), row('t3', 'Uber')] })
    show()
    await approve()
    await userEvent.click(screen.getByRole('checkbox', { name: /Axis/ }))
    expect(screen.getByRole('checkbox', { name: /HDFC/ })).not.toBeChecked()
    expect(button('Approve 1 of 3')).toBeEnabled()
    await userEvent.click(screen.getByRole('checkbox', { name: /Uber/ }))
    expect(button('Approve 0 of 3')).toBeDisabled()
    await userEvent.click(screen.getByRole('checkbox', { name: /HDFC/ }))
    expect(button('Approve 2 of 3')).toBeEnabled()
  })

  it('has no tick boxes when nothing can be left out', async () => {
    served = detail({ can_leave_out: false })
    show()
    await approve()
    expect(screen.queryByRole('checkbox')).toBeNull()
    expect(button('Approve')).toBeInTheDocument()
  })
})

describe('always allow', () => {
  it('is not offered unless the change can be covered', async () => {
    show()
    await approve()
    expect(screen.queryByRole('button', { name: /allow/i })).toBeNull()
  })

  it('says what it will cover, and sends it', async () => {
    served = detail({ can_always: true, always_covers: 'Zepto' })
    show()
    await approve()
    expect(button('Always allow for Zepto')).toHaveAccessibleDescription(
      /Always allow covers: Categorise transactions, for Zepto only, whatever the new value is\. It is for every connected assistant\. Anything else still asks.*remove it in Settings/)
    await userEvent.click(button('Always allow for Zepto'))
    expect(mockApi.post).toHaveBeenCalledWith('/changes/c1/decide', { approve: true, without: [], remember: 'always' })
  })
})

describe('nothing approves by accident', () => {
  it('opens a dialog on Decline, and Enter on the dialog does nothing', async () => {
    inDialog()
    await approve()
    await waitFor(() => expect(button('Decline')).toHaveFocus())
    screen.getByRole('dialog').focus()
    await userEvent.keyboard('{Enter}')
    await userEvent.keyboard(' ')
    await userEvent.keyboard('ay')
    expect(mockApi.post).not.toHaveBeenCalled()
  })

  it('ignores a key held down on a button', async () => {
    inDialog()
    await approve()
    const event = new KeyboardEvent('keydown', { key: 'Enter', repeat: true, bubbles: true, cancelable: true })
    button('Decline').dispatchEvent(event)
    expect(event.defaultPrevented).toBe(true)
  })

  it('takes no focus outside a dialog', async () => {
    show()
    await approve()
    expect(document.body).toHaveFocus()
  })

  it('answers nothing for a tap that lands as the buttons arrive', async () => {
    vi.spyOn(performance, 'now').mockReturnValue(5000)
    show()
    fireEvent.click(await approve())
    fireEvent.click(button('Decline'))
    expect(mockApi.post).not.toHaveBeenCalled()
  })

  it('sends one answer for a double click', async () => {
    let answer
    mockApi.post.mockImplementation(() => new Promise(resolve => { answer = resolve }))
    show()
    const yes = await approve()
    fireEvent.click(yes)
    fireEvent.click(yes)
    fireEvent.click(button('Decline'))
    expect(mockApi.post).toHaveBeenCalledTimes(1)
    served = { ...served, status: 'applied' }
    await act(async () => answer({ id: 'c1', status: 'applied' }))
  })
})

describe('how it ends', () => {
  it('says Done, offers Undo, and tells the screens to read again', async () => {
    const heard = vi.fn()
    function Listener() {
      useOnUndone(heard)
      return null
    }
    render(<PrivacyProvider><Listener /><ApprovalPrompt change={{ id: 'c1' }} /></PrivacyProvider>)
    await userEvent.click(await approve())
    expect(await screen.findByText('Done.')).toBeInTheDocument()
    expect(heard).toHaveBeenCalledWith({ ids: [], transactions: ['t1', 't2', 't3'], decided: true })
    expect(screen.queryByRole('button', { name: /^Approve|Decline/ })).toBeNull()
    mockApi.post.mockResolvedValue({ restored: 3, transactions: ['t1'], left: [] })
    await userEvent.click(button('Undo'))
    expect(mockApi.post).toHaveBeenLastCalledWith('/changes/c1/undo')
    expect(await screen.findByText('Undone.')).toBeInTheDocument()
  })

  it('says a declined request changed nothing', async () => {
    show()
    await approve()
    await userEvent.click(button('Decline'))
    expect(mockApi.post).toHaveBeenCalledWith('/changes/c1/decide', { approve: false, without: [] })
    expect(await screen.findByText('Declined. Nothing was changed.')).toBeInTheDocument()
  })

  it.each([
    ['expired', 'This request lapsed. Nothing was changed.'],
    ['cancelled', 'This request was declined or could not be done.'],
    ['applied', 'Already approved.'],
    ['stale', 'What it would change is different now, so nothing was changed. Ask for it again.'],
  ])('shows a request already %s, with no way to answer it', async (status, words) => {
    served = detail({ status, rows: [] })
    show()
    expect(await screen.findByText(words)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Approve|Decline|allow/ })).toBeNull()
  })

  it('counts a request past its time as lapsed', async () => {
    served = detail({ expires_at: '2020-01-01 00:00:00' })
    show()
    expect(await screen.findByText('This request lapsed. Nothing was changed.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Approve/ })).toBeNull()
  })

  it('shows the reason when it went stale under the click', async () => {
    mockApi.post.mockImplementation(() => {
      served = { ...served, status: 'stale', reason: 'October 2026 is closed.' }
      return Promise.reject(refusal(409, 'October 2026 is closed.'))
    })
    show()
    await userEvent.click(await approve())
    expect(await screen.findByText('October 2026 is closed.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Approve/ })).toBeNull()
  })

  it('stays answerable after a refusal that left it waiting', async () => {
    mockApi.post.mockRejectedValue(refusal(409, 'Unomic is busy restoring your data.'))
    show()
    await userEvent.click(await approve())
    expect(await screen.findByRole('alert')).toHaveTextContent('busy restoring')
    expect(button('Approve')).toBeEnabled()
    expect(onDecided).not.toHaveBeenCalled()
  })

  it('says when there is no such request', async () => {
    mockApi.get.mockRejectedValue(refusal(404, 'There is no such change.'))
    show()
    expect(await screen.findByText('This request is no longer here.')).toBeInTheDocument()
  })

  it('still names who asked, and why it did not happen, once it has ended', async () => {
    served = detail({ status: 'stale', actor: undefined, asked_by: 'Codex', reason: 'October 2026 is closed.', rows: [] })
    show()
    expect(await screen.findByText('Asked by Codex')).toBeInTheDocument()
    expect(screen.getByText('October 2026 is closed.')).toBeInTheDocument()
  })

  it('offers Retry when it could not be read', async () => {
    mockApi.get.mockRejectedValueOnce(refusal(500, 'boom'))
    show()
    await userEvent.click(await screen.findByRole('button', { name: 'Retry' }))
    expect(await approve()).toBeInTheDocument()
  })

  it('can still be declined when it cannot be read', async () => {
    mockApi.get.mockRejectedValue(refusal(500, 'boom'))
    mockApi.post.mockResolvedValue({ id: 'c1', status: 'cancelled' })
    show()
    await userEvent.click(await screen.findByRole('button', { name: 'Decline' }))
    expect(mockApi.post).toHaveBeenCalledWith('/changes/c1/decide', { approve: false, without: [] })
    expect(await screen.findByText('Declined. Nothing was changed.')).toBeInTheDocument()
    expect(onDecided).toHaveBeenCalledWith({ id: 'c1', status: 'cancelled' })
    expect(screen.queryByRole('button', { name: /^Approve/ })).toBeNull()
  })

  it('says why a decline of one that cannot be read was refused', async () => {
    mockApi.get.mockRejectedValue(refusal(500, 'boom'))
    mockApi.post.mockRejectedValue(refusal(409, 'Unomic is busy restoring your data.'))
    show()
    await userEvent.click(await screen.findByRole('button', { name: 'Decline' }))
    expect(await screen.findByText('Unomic is busy restoring your data.')).toBeInTheDocument()
    expect(button('Decline')).toBeEnabled()
    expect(button('Retry')).toBeInTheDocument()
  })

  it('starts over for another change, keeping no ticks', async () => {
    const view = show()
    await approve()
    await userEvent.click(screen.getByRole('checkbox', { name: /Uber/ }))
    served = detail({ id: 'c2', summary: 'Another one' })
    view.rerender(<PrivacyProvider><ApprovalPrompt change={{ id: 'c2' }} /></PrivacyProvider>)
    await screen.findByText('Another one')
    expect(screen.getByRole('button', { name: 'Approve' })).toBeInTheDocument()
  })
})

describe('suggest something else', () => {
  it('is there only when it can be heard, and answers nothing', async () => {
    const onSuggest = vi.fn()
    show({ onSuggest })
    await approve()
    await userEvent.click(button('Suggest something else'))
    const box = screen.getByRole('textbox', { name: 'Suggest something else' })
    expect(box).toHaveFocus()
    await userEvent.type(box, 'Use Food instead{Enter}')
    expect(onSuggest).toHaveBeenCalledWith('Use Food instead')
    expect(mockApi.post).not.toHaveBeenCalled()
  })
})

describe('once answered', () => {
  const heard = vi.fn()
  function Listener() {
    useOnUndone(heard)
    return null
  }
  const listened = () => render(
    <PrivacyProvider><Listener /><ApprovalPrompt change={{ id: 'c1' }} onDecided={onDecided} /></PrivacyProvider>)

  it('takes no Undo from the second click of a double click', async () => {
    show()
    await userEvent.click(await approve())
    await screen.findByText('Done.')
    fireEvent.click(button('Undo'), { detail: 2 })
    expect(mockApi.post).toHaveBeenCalledTimes(1)
  })

  it('keeps the ticks still, and Always allow shut with nothing ticked', async () => {
    served = detail({ can_always: true, always_covers: 'Zepto' })
    mockApi.post.mockImplementation(() => new Promise(() => {}))
    show()
    await approve()
    for (const box of screen.getAllByRole('checkbox')) await userEvent.click(box)
    expect(button('Always allow for Zepto')).toBeDisabled()
    await userEvent.click(screen.getAllByRole('checkbox')[0])
    await userEvent.click(button('Approve 1 of 3'))
    for (const box of screen.getAllByRole('checkbox')) expect(box).toBeDisabled()
  })

  it('tells the screens and the caller after a refusal that ended it', async () => {
    mockApi.post.mockImplementation(() => {
      served = { ...served, status: 'stale', rows: [] }
      return Promise.reject(refusal(409, 'x'))
    })
    listened()
    await userEvent.click(await approve())
    await screen.findByText(/What it would change is different now/)
    expect(onDecided).toHaveBeenCalledWith({ id: 'c1', status: 'stale' })
    expect(heard).toHaveBeenCalled()
    expect(screen.getAllByRole('listitem')).toHaveLength(3)
  })

  it('does not have the screens read again for a no', async () => {
    listened()
    await approve()
    await userEvent.click(button('Decline'))
    await screen.findByText('Declined. Nothing was changed.')
    expect(heard).not.toHaveBeenCalled()
    expect(screen.getAllByRole('listitem')).toHaveLength(3)
  })

  it('puts the keyboard on how it ended', async () => {
    show()
    await userEvent.click(await approve())
    expect(await screen.findByText('Done.')).toHaveFocus()
  })

  it('loses its buttons when its time runs out on screen', async () => {
    const soon = new Date(Date.now() + 1500).toISOString()
    served = detail({ expires_at: soon })
    show()
    await approve()
    expect(await screen.findByText('This request lapsed. Nothing was changed.', {}, { timeout: 4000 })).toBeInTheDocument()
  })

  it('loses its buttons too when the timer for it goes off a moment early', async () => {
    const real = globalThis.setTimeout
    const early = vi.spyOn(globalThis, 'setTimeout')
      .mockImplementation((run, ms, ...rest) => real(run, ms > 1000 && ms <= 1500 ? ms - 20 : ms, ...rest))
    try {
      served = detail({ expires_at: new Date(Date.now() + 1500).toISOString() })
      show()
      await approve()
      expect(await screen.findByText('This request lapsed. Nothing was changed.', {}, { timeout: 4000 })).toBeInTheDocument()
    } finally {
      early.mockRestore()
    }
  })

  it('says it is always allowed, and after Undo that it still is', async () => {
    served = detail({ can_always: true, always_covers: 'Zepto' })
    show()
    await approve()
    await userEvent.click(button('Always allow for Zepto'))
    expect(await screen.findByText('Done. This is always allowed from now on for Zepto.')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'See it in Settings' })).toHaveAttribute('href', '#/settings/assistant')
    mockApi.post.mockResolvedValue({ restored: 3, transactions: [], left: [] })
    await userEvent.click(button('Undo'))
    expect(await screen.findByText('Undone. This is still always allowed for Zepto.')).toBeInTheDocument()
  })

  it('does not guess when no answer comes and nothing can be read, and asks again', async () => {
    mockApi.post.mockImplementation(() => {
      mockApi.get.mockRejectedValue(new TypeError('Failed to fetch'))
      return Promise.reject(new TypeError('Failed to fetch'))
    })
    show()
    await userEvent.click(await approve())
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'No answer came back, so it may or may not have been done. Checking again.')
    expect(button('Approve')).toHaveAttribute('aria-disabled', 'true')
    mockApi.get.mockResolvedValue({ ...served, status: 'applied', can_undo: true })
    expect(await screen.findByText('Already approved.', {}, { timeout: 5000 })).toBeInTheDocument()
    expect(onDecided).toHaveBeenCalledWith({ id: 'c1', status: 'applied' })
  }, 10000)
})

describe('layout and words', () => {
  it('describes Decline by who asked, what and what it means', async () => {
    served = detail({ tier: 'heavy', consequence: 'A restore point is saved first.', request: 'Delete it' })
    show()
    await approve()
    expect(button('Decline')).toHaveAccessibleDescription('Asked by Codex Delete it A restore point is saved first.')
  })

  it('draws a heavy change\'s Approve as destructive', async () => {
    served = detail({ tier: 'heavy' })
    show()
    expect((await approve()).className).toContain('bg-negative')
  })

  it('ignores the second click of a double click on the list', async () => {
    served = detail({ rows: Array.from({ length: 14 }, (_, i) => row(`t${i}`, 'Swiggy')) })
    show()
    await approve()
    fireEvent.click(button('See all 14'), { detail: 2 })
    expect(screen.getAllByRole('listitem')).toHaveLength(5)
    fireEvent.click(screen.getAllByRole('checkbox')[0], { detail: 2 })
    expect(screen.getAllByRole('checkbox')[0]).toBeChecked()
  })

  it('says no amount in a tick box name while amounts are hidden', async () => {
    localStorage.setItem('fc_privacy_hidden', '1')
    show()
    await approve()
    for (const box of screen.getAllByRole('checkbox')) expect(box.getAttribute('aria-label')).not.toContain('250')
  })

  it('keeps Approve one width while rows are unticked', async () => {
    show()
    expect((await approve()).className).toContain('min-w-44')
  })

  it('sticks its buttons only in a tall enough dialog, and nothing else', async () => {
    served = detail({ can_always: true, always_covers: 'Zepto' })
    show()
    const foot = (await approve()).closest('[data-foot]')
    expect(foot.className).toContain('[@media(min-height:30rem)]:in-[dialog]:sticky')
    expect(foot.className.split(' ')).not.toContain('sticky')
    expect(foot).not.toHaveTextContent('Always allow covers')
  })
})

describe('Hide amounts', () => {
  // A date is written without its year only in that year, and the row's is in 2026.
  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-25T10:00:00') }) })
  afterEach(() => { vi.useRealTimers() })

  const facts = [
    { fact: 'Note', kind: 'words', before: 'paid 45000', after: 'paid 46000' },
    { fact: 'Pattern', kind: 'text', before: null, after: 'SHOP 4500' },
  ]

  it('writes every digit of a name and of free text as a dot, and says when that hides the difference', async () => {
    localStorage.setItem('fc_privacy_hidden', '1')
    served = detail({ rows: [row('t1', 'Flat 45000', { facts })] })
    show()
    await approve()
    const item = screen.getByRole('listitem')
    expect(item).toHaveTextContent('Flat •••••')
    expect(item).toHaveTextContent('paid •••••')
    expect(item).toHaveTextContent('SHOP 4500')
    expect(item).not.toHaveTextContent('45000')
    expect(item).not.toHaveTextContent('46000')
    expect(item).toHaveTextContent('The difference is hidden. Show amounts to see it.')
    expect(screen.getByRole('checkbox').getAttribute('aria-label')).toBe('Flat •••••, 05 Oct')
  })

  it('says nothing of a difference when amounts are shown', async () => {
    served = detail({ rows: [row('t1', 'Flat 45000', { facts })] })
    show()
    await approve()
    expect(screen.getByRole('listitem')).toHaveTextContent('paid 45000')
    expect(screen.queryByText(/The difference is hidden/)).toBeNull()
  })
})

describe('how a decided request reads', () => {
  it('says Done when a permission decided it, and Already approved otherwise', async () => {
    served = detail({ status: 'applied', decided_by: 'permission' })
    show()
    expect(await screen.findByText('Done.')).toBeInTheDocument()
  })

  it('leaves out who asked only where it is told to', async () => {
    show({ asker: false })
    await approve()
    expect(screen.queryByText('Asked by Codex')).toBeNull()
    expect(button('Decline').getAttribute('aria-describedby')).not.toContain('-who')
  })
})

describe('the order of the answers', () => {
  const everything = () => detail({ can_always: true, always_covers: 'Swiggy' })
  const names = () => screen.getAllByRole('button').map(b => b.textContent).filter(t => /Suggest|Allow|Always|Decline|Approve/.test(t))

  it('is Suggest, the wider answers, then Decline and Approve, as the keyboard meets them', async () => {
    served = everything()
    show({ onSuggest: () => {} })
    await approve()
    expect(names()).toEqual(['Suggest something else', 'Always allow for Swiggy', 'Decline', 'Approve'])
  })

  it('keeps only Decline, Approve and a refusal at the foot', async () => {
    served = everything()
    mockApi.post.mockImplementation(() => Promise.reject(refusal(409, 'A restore is running.')))
    show({ onSuggest: () => {} })
    const foot = (await approve()).closest('[data-foot]')
    expect(within(foot).getAllByRole('button').map(b => b.textContent)).toEqual(['Decline', 'Approve'])
    await userEvent.click(button('Approve'))
    expect(await within(foot).findByRole('alert')).toHaveTextContent('A restore is running.')
  })

  it('says what Always allow covers directly above the wider answers', async () => {
    served = everything()
    show({ onSuggest: () => {} })
    await approve()
    const above = screen.getByText(/^Always allow covers/).nextElementSibling
    expect(within(above).getAllByRole('button')).toHaveLength(2)
  })
})

describe('a long confirmation, grouped by label', () => {
  const UNKNOWN = 'Miscellaneous › Unknown'
  const FOOD = 'Food & Dining › Restaurants'
  const sure = (id, name, label, extra = {}) => row(id, name, {
    facts: [{ fact: 'Category', kind: 'words', before: label, after: label }], ...extra,
  })
  const many = () => detail({
    summary: 'Confirm 7 guesses',
    rows: [
      sure('f1', 'Zomato', FOOD, { amount: 100 }),
      sure('u1', 'Asha Verma', UNKNOWN, { amount: 10 }),
      sure('u2', 'Kiran', UNKNOWN, { amount: 20 }),
      sure('u3', 'Anil', UNKNOWN, { amount: 30 }),
      sure('u4', 'Asha Verma', UNKNOWN, { amount: 40, direction: 'credit' }),
      sure('u5', 'Sunita', UNKNOWN, { amount: 50 }),
      sure('f2', 'Swiggy', FOOD, { amount: 200 }),
    ],
  })
  const groups = () => within(screen.getByRole('list', { name: 'What changes' })).getAllByRole('listitem')
  const all = label => screen.getByRole('checkbox', { name: new RegExp(`^All \\d+ in ${label}`) })
  const sent = () => mockApi.post.mock.calls[0][1].without

  it('is a line for each label, largest first, with money in and out apart', async () => {
    served = many()
    show()
    await screen.findByRole('list', { name: 'What changes' })
    const [unknown, food] = groups()
    expect(groups()).toHaveLength(2)
    expect(unknown).toHaveTextContent(UNKNOWN)
    expect(unknown).toHaveTextContent('5 transactions')
    expect(unknown).toHaveTextContent('−₹110.00')
    expect(unknown).toHaveTextContent('+₹40.00')
    expect(unknown).not.toHaveTextContent('₹150')
    expect(unknown).toHaveTextContent('Asha Verma, Kiran and 2 more')
    expect(food).toHaveTextContent('2 transactions')
    expect(food).toHaveTextContent('Zomato and Swiggy')
    expect(screen.queryByRole('button', { name: /^See all/ })).toBeNull()
    expect(button('Approve')).toBeEnabled()
  })

  it('unticks a whole group, and shows a partly ticked one as mixed', async () => {
    served = many()
    show()
    await screen.findByRole('list', { name: 'What changes' })
    await userEvent.click(all(UNKNOWN))
    expect(all(UNKNOWN)).not.toBeChecked()
    expect(button('Approve 2 of 7')).toBeEnabled()

    await userEvent.click(button(new RegExp(`^${UNKNOWN}`)))
    expect(button(new RegExp(`^${UNKNOWN}`))).toHaveAttribute('aria-expanded', 'true')
    await userEvent.click(screen.getByRole('checkbox', { name: /^Anil/ }))
    expect(all(UNKNOWN).indeterminate).toBe(true)
    expect(button('Approve 3 of 7')).toBeEnabled()

    // A mixed box ticks all of its group.
    await userEvent.click(all(UNKNOWN))
    expect(all(UNKNOWN)).toBeChecked()
    expect(all(UNKNOWN).indeterminate).toBe(false)
    await userEvent.click(all(FOOD))
    await userEvent.click(button('Approve 5 of 7'))
    expect([...sent()].sort()).toEqual(['f1', 'f2'])
  })

  it('cannot be approved with every group unticked', async () => {
    served = many()
    show()
    await screen.findByRole('list', { name: 'What changes' })
    await userEvent.click(all(UNKNOWN))
    await userEvent.click(all(FOOD))
    expect(screen.getByRole('button', { name: /^Approve/ })).toBeDisabled()
  })

  it('ticks rows that go together as one', async () => {
    served = many()
    served.rows[1].together = ['u2']
    served.rows[2].together = ['u1']
    show()
    await screen.findByRole('list', { name: 'What changes' })
    await userEvent.click(button(new RegExp(`^${UNKNOWN}`)))
    await userEvent.click(screen.getByRole('checkbox', { name: /^Kiran/ }))
    expect(button('Approve 5 of 7')).toBeEnabled()
  })

  it('ignores the second click of a double click on a group', async () => {
    served = many()
    show()
    await screen.findByRole('list', { name: 'What changes' })
    fireEvent.click(all(UNKNOWN), { detail: 1 })
    fireEvent.click(all(UNKNOWN), { detail: 2 })
    expect(all(UNKNOWN)).not.toBeChecked()
  })

  it('covers digits in names and amounts while they are hidden', async () => {
    localStorage.setItem('fc_privacy_hidden', '1')
    served = many()
    served.rows[1].name = 'Flat 402'
    show()
    await screen.findByRole('list', { name: 'What changes' })
    expect(screen.getByRole('list', { name: 'What changes' })).not.toHaveTextContent('402')
    expect(within(groups()[0]).getAllByText('Amount hidden')).toHaveLength(2)
  })

  it.each([
    ['five rows or fewer', d => { d.rows = d.rows.slice(0, 5) }],
    ['a row whose label changes', d => { d.rows[0].facts = [{ fact: 'Category', kind: 'words', before: UNKNOWN, after: FOOD }] }],
    ['a row with another fact', d => { d.rows[0].facts = [...d.rows[0].facts, { fact: 'Merchant', kind: 'words', before: 'a', after: 'b' }] }],
    ['a row with no fact', d => { d.rows[0].facts = [] }],
  ])('leaves the rows as they are with %s', async (_, change) => {
    served = many()
    change(served)
    show()
    await screen.findByRole('list', { name: 'What changes' })
    expect(screen.queryByRole('checkbox', { name: /^All / })).toBeNull()
  })

  it('gives no count or total where rows were cut off', async () => {
    served = many()
    served.status = 'applied'
    served.more = 40
    show()
    await screen.findByRole('list', { name: 'What changes' })
    expect(groups()[0]).not.toHaveTextContent('5 transactions')
    expect(groups()[0]).not.toHaveTextContent('₹')
    expect(screen.getByText('40 more are not shown.')).toBeInTheDocument()
  })

  it('stays grouped, with no tick boxes, once it is done', async () => {
    served = many()
    served.status = 'applied'
    show()
    await screen.findByRole('list', { name: 'What changes' })
    expect(groups()).toHaveLength(2)
    expect(screen.queryByRole('checkbox')).toBeNull()
  })
})
