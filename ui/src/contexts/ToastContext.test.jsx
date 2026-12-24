import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, fireEvent, act } from '@testing-library/react'
import { PrivacyProvider } from './PrivacyContext.jsx'
import { ToastProvider, reloadWithToast, useToast } from './ToastContext.jsx'
import { announceUndone } from '../lib/undone.js'

function Caller({ message }) {
  const toast = useToast()
  return <button onClick={() => toast(message, 'error', 60_000)}>raise</button>
}

function renderToast(message) {
  render(
    <PrivacyProvider>
      <ToastProvider>
        <Caller message={message} />
      </ToastProvider>
    </PrivacyProvider>
  )
  fireEvent.click(screen.getByRole('button', { name: 'raise' }))
}

const WARNING = "Opening balance ₹12,000.00 doesn't match the closing balance ₹11,500.00 - a statement in between may be missing."

beforeEach(() => localStorage.clear())

describe('toasts and privacy mode', () => {
  it('shows a server message as written while amounts are shown', () => {
    renderToast(WARNING)
    expect(screen.getByText(WARNING)).toBeInTheDocument()
  })

  it('masks the amounts in a message while amounts are hidden', () => {
    localStorage.setItem('fc_privacy_hidden', '1')
    renderToast(WARNING)
    expect(screen.queryByText(/₹/)).not.toBeInTheDocument()
    expect(screen.getByText(/a statement in between may be missing/)).toBeInTheDocument()
  })

  it('masks a toast that is already showing when amounts get hidden', () => {
    renderToast(WARNING)
    fireEvent.keyDown(window, { key: 'P', shiftKey: true })
    expect(screen.queryByText(/₹/)).not.toBeInTheDocument()
  })
})

function renderApp() {
  return render(<PrivacyProvider><ToastProvider><p>app</p></ToastProvider></PrivacyProvider>)
}

describe('reloadWithToast', () => {
  beforeEach(() => sessionStorage.clear())

  it('shows the message once after the reload, then forgets it', () => {
    const reload = vi.fn()
    vi.stubGlobal('location', { ...window.location, reload })
    reloadWithToast('Restored 7 payments from backup.db.', 'success')
    expect(reload).toHaveBeenCalledOnce()
    vi.unstubAllGlobals()

    const { unmount } = renderApp()
    expect(screen.getByText('Restored 7 payments from backup.db.')).toBeInTheDocument()
    unmount()

    renderApp()
    expect(screen.queryByText('Restored 7 payments from backup.db.')).not.toBeInTheDocument()
  })

  it('ignores a malformed parked message', () => {
    sessionStorage.setItem('fc_toast_after_reload', '{not json')
    renderApp()
    expect(screen.getByText('app')).toBeInTheDocument()
    expect(sessionStorage.getItem('fc_toast_after_reload')).toBeNull()
  })
})

function Raiser({ calls }) {
  const toast = useToast()
  return (
    <>
      {calls.map(([label, ...args]) => (
        <button key={label} onClick={() => toast(...args)}>{label}</button>
      ))}
    </>
  )
}

function renderRaiser(calls) {
  render(<PrivacyProvider><ToastProvider><Raiser calls={calls} /></ToastProvider></PrivacyProvider>)
}

describe('toasts stack, at most three', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('shows a second toast beside the first instead of replacing it', () => {
    renderRaiser([['one', 'First message'], ['two', 'Second message']])
    fireEvent.click(screen.getByText('one'))
    fireEvent.click(screen.getByText('two'))
    expect(screen.getByText('First message')).toBeInTheDocument()
    expect(screen.getByText('Second message')).toBeInTheDocument()
  })

  it('drops the oldest when a fourth arrives', () => {
    renderRaiser([['a', 'Msg A'], ['b', 'Msg B'], ['c', 'Msg C'], ['d', 'Msg D']])
    for (const label of ['a', 'b', 'c', 'd']) fireEvent.click(screen.getByText(label))
    expect(screen.queryByText('Msg A')).not.toBeInTheDocument()
    for (const m of ['Msg B', 'Msg C', 'Msg D']) expect(screen.getByText(m)).toBeInTheDocument()
  })

  it('gives every toast its own timer', () => {
    renderRaiser([['one', 'First message', 'info', 1000], ['two', 'Second message', 'info', 5000]])
    fireEvent.click(screen.getByText('one'))
    act(() => { vi.advanceTimersByTime(500) })
    fireEvent.click(screen.getByText('two'))
    act(() => { vi.advanceTimersByTime(600) })
    expect(screen.queryByText('First message')).not.toBeInTheDocument()
    expect(screen.getByText('Second message')).toBeInTheDocument()
    act(() => { vi.advanceTimersByTime(4500) })
    expect(screen.queryByText('Second message')).not.toBeInTheDocument()
  })

  it('shows the same message once, and starts its timer again', () => {
    renderRaiser([['go', 'Saved', 'info', 2000]])
    fireEvent.click(screen.getByText('go'))
    act(() => { vi.advanceTimersByTime(1500) })
    fireEvent.click(screen.getByText('go'))
    expect(screen.getAllByText('Saved')).toHaveLength(1)
    act(() => { vi.advanceTimersByTime(1500) })
    expect(screen.getByText('Saved')).toBeInTheDocument()
    act(() => { vi.advanceTimersByTime(600) })
    expect(screen.queryByText('Saved')).not.toBeInTheDocument()
  })

  it('keeps both toasts when two carry an action, so neither Undo is lost', () => {
    const first = vi.fn()
    const second = vi.fn()
    renderRaiser([
      ['one', 'Unpaired Priya', 'success', { action: { label: 'Undo', onClick: first } }],
      ['two', 'Unpaired Priya', 'success', { action: { label: 'Undo', onClick: second } }],
    ])
    fireEvent.click(screen.getByText('one'))
    fireEvent.click(screen.getByText('two'))
    const undos = screen.getAllByRole('button', { name: 'Undo' })
    expect(undos).toHaveLength(2)
    fireEvent.click(undos[0])
    expect(first).toHaveBeenCalledOnce()
    expect(screen.getAllByRole('button', { name: 'Undo' })).toHaveLength(1)
  })

  it('does not let a plain repeat replace a toast that has an action', () => {
    renderRaiser([
      ['one', 'Sorted', 'success', { action: { label: 'Undo', onClick: () => {} } }],
      ['two', 'Sorted', 'success'],
    ])
    fireEvent.click(screen.getByText('one'))
    fireEvent.click(screen.getByText('two'))
    expect(screen.getAllByText('Sorted')).toHaveLength(2)
    expect(screen.getByRole('button', { name: 'Undo' })).toBeInTheDocument()
  })

  it('can be dismissed by hand', () => {
    renderRaiser([['go', 'Saved']])
    fireEvent.click(screen.getByText('go'))
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss notification' }))
    expect(screen.queryByText('Saved')).not.toBeInTheDocument()
  })

  it('carries one action: clicking it runs it and closes the toast', () => {
    const undo = vi.fn()
    renderRaiser([['go', 'Sorted as Food', 'success', { action: { label: 'Undo', onClick: undo } }]])
    fireEvent.click(screen.getByText('go'))
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    expect(undo).toHaveBeenCalledOnce()
    expect(screen.queryByText('Sorted as Food')).not.toBeInTheDocument()
  })

  it('keeps a toast with an action on screen longer than a plain one, and an error longer than both', () => {
    renderRaiser([
      ['plain', 'Plain message'],
      ['acting', 'Acting message', 'info', { action: { label: 'Undo', onClick: () => {} } }],
      ['bad', 'Bad message', 'error'],
    ])
    fireEvent.click(screen.getByText('plain'))
    act(() => { vi.advanceTimersByTime(3000) })
    expect(screen.queryByText('Plain message')).not.toBeInTheDocument()
    fireEvent.click(screen.getByText('acting'))
    act(() => { vi.advanceTimersByTime(3000) })
    expect(screen.getByText('Acting message')).toBeInTheDocument()
    fireEvent.click(screen.getByText('bad'))
    act(() => { vi.advanceTimersByTime(5000) })
    expect(screen.getByText('Bad message')).toBeInTheDocument()
    act(() => { vi.advanceTimersByTime(1100) })
    expect(screen.queryByText('Bad message')).not.toBeInTheDocument()
  })

  it('announces errors as alerts and the rest politely', () => {
    renderRaiser([['bad', 'Broke', 'error'], ['fine', 'Fine', 'success']])
    fireEvent.click(screen.getByText('bad'))
    expect(screen.getByRole('alert')).toHaveTextContent('Broke')
    fireEvent.click(screen.getByText('fine'))
    expect(screen.getByRole('status')).toHaveTextContent('Fine')
  })

  it('keeps its live regions mounted, so a new toast is announced rather than swapped out of the page', () => {
    renderRaiser([['one', 'First message'], ['two', 'Second message'], ['bad', 'Broke', 'error']])
    const status = screen.getByRole('status')
    const alert = screen.getByRole('alert')
    expect(status).toBeEmptyDOMElement()
    expect(alert).toBeEmptyDOMElement()
    fireEvent.click(screen.getByText('one'))
    fireEvent.click(screen.getByText('two'))
    expect(screen.getByRole('status')).toBe(status)
    expect(status).toHaveTextContent('First message')
    expect(status).toHaveTextContent('Second message')
    fireEvent.click(screen.getByText('bad'))
    expect(screen.getByRole('alert')).toBe(alert)
    expect(alert).toHaveTextContent('Broke')
    expect(status).not.toHaveTextContent('Broke')
  })

  it('still takes a duration as the third argument', () => {
    renderRaiser([['timed', 'Timed message', 'info', 1000]])
    fireEvent.click(screen.getByText('timed'))
    act(() => { vi.advanceTimersByTime(1100) })
    expect(screen.queryByText('Timed message')).not.toBeInTheDocument()
  })

  it('does not run an action twice when it is clicked twice', () => {
    const undo = vi.fn()
    renderRaiser([['go', 'Sorted', 'success', { action: { label: 'Undo', onClick: undo } }]])
    fireEvent.click(screen.getByText('go'))
    const button = screen.getByRole('button', { name: 'Undo' })
    fireEvent.click(button)
    fireEvent.click(button)
    expect(undo).toHaveBeenCalledOnce()
  })
})

describe('toasts that are done with', () => {
  function Answers() {
    const toast = useToast()
    return (
      <>
        <button onClick={() => toast('First', 'success', { key: 'answer', action: { label: 'Undo', onClick() {} } })}>first</button>
        <button onClick={() => toast('Second', 'success', { key: 'answer', action: { label: 'Undo', onClick() {} } })}>second</button>
        <button onClick={() => toast('Refused', 'error', { duration: 0 })}>refuse</button>
        <button onClick={() => toast.clear()}>clear</button>
      </>
    )
  }
  const press = name => fireEvent.click(screen.getByRole('button', { name }))
  const show = () => render(<PrivacyProvider><ToastProvider><Answers /></ToastProvider></PrivacyProvider>)

  it('lets one answer take the place of the last', () => {
    show()
    press('first')
    press('second')
    expect(screen.queryByText('First')).toBeNull()
    expect(screen.getByText('Second')).toBeInTheDocument()
  })

  it('keeps a refusal until it is dismissed, through time and a clear', () => {
    vi.useFakeTimers()
    try {
      show()
      press('first')
      press('refuse')
      press('clear')
      act(() => vi.advanceTimersByTime(120_000))
      expect(screen.queryByText('First')).toBeNull()
      expect(screen.getByText('Refused')).toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('a message that has to be read', () => {
  function Raiser() {
    const toast = useToast()
    let n = 0
    return (
      <>
        <button onClick={() => toast('Left as it is: Swiggy.', 'info', { duration: 0 })}>stay</button>
        <button onClick={() => toast(`Saved ${++n}`, 'success', { action: { label: 'Undo', onClick() {} } })}>save</button>
        <button onClick={() => toast.clear()}>clear</button>
      </>
    )
  }
  const press = name => fireEvent.click(screen.getByRole('button', { name }))
  const show = () => render(<PrivacyProvider><ToastProvider><Raiser /></ToastProvider></PrivacyProvider>)

  it('is not pushed out by later messages, nor taken away by a clear', () => {
    show()
    press('stay')
    press('save')
    press('save')
    press('save')
    expect(screen.getByText('Left as it is: Swiggy.')).toBeInTheDocument()
    press('clear')
    expect(screen.getByText('Left as it is: Swiggy.')).toBeInTheDocument()
  })

  it('says what each Undo belongs to', () => {
    show()
    press('save')
    press('save')
    const [first, second] = screen.getAllByRole('button', { name: 'Undo' })
    expect(first).toHaveAccessibleDescription('Saved 1')
    expect(second).toHaveAccessibleDescription('Saved 2')
  })

  it('gives the keyboard back to where it was once its Undo is pressed', () => {
    show()
    const save = screen.getByRole('button', { name: 'save' })
    press('save')
    save.focus()
    const undo = screen.getByRole('button', { name: 'Undo' })
    act(() => undo.focus())
    fireEvent.click(undo)
    expect(document.activeElement).toBe(save)
  })
})

describe('a change that has been undone', () => {
  function Two() {
    const toast = useToast()
    return (
      <button onClick={() => {
        toast('Saved one', 'success', { action: { label: 'Undo', onClick: () => {}, changes: ['a'] } })
        toast('Saved two', 'success', { action: { label: 'Undo', onClick: () => {}, changes: ['b'] } })
      }}>save</button>
    )
  }
  it('takes away the message that offered to undo it, and no other', () => {
    render(<PrivacyProvider><ToastProvider><Two /></ToastProvider></PrivacyProvider>)
    fireEvent.click(screen.getByText('save'))
    act(() => announceUndone({ ids: ['a'], transactions: [] }))
    expect(screen.queryByText('Saved one')).toBeNull()
    expect(screen.getByText('Saved two')).toBeInTheDocument()
  })
})
