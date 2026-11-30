import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, act, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ToastStack } from './Toast.jsx'
import { Dialog } from './Dialog.jsx'

const info = { id: 1, message: 'Saved', type: 'info', duration: 2500 }
const error = { id: 2, message: 'Could not save', type: 'error', duration: 6000 }
const success = { id: 3, message: 'Sorted as Food', type: 'success', duration: 2500 }

describe('ToastStack', () => {
  it('keeps both live regions mounted and empty when there is nothing to say', () => {
    render(<ToastStack toasts={[]} onDismiss={() => {}} />)
    expect(screen.getByRole('status')).toBeEmptyDOMElement()
    expect(screen.getByRole('alert')).toBeEmptyDOMElement()
  })

  it('announces errors as alerts and everything else politely', () => {
    render(<ToastStack toasts={[info, error, success]} onDismiss={() => {}} />)
    expect(within(screen.getByRole('alert')).getByText('Could not save')).toBeInTheDocument()
    const status = screen.getByRole('status')
    expect(within(status).getByText('Saved')).toBeInTheDocument()
    expect(within(status).getByText('Sorted as Food')).toBeInTheDocument()
    expect(within(status).queryByText('Could not save')).not.toBeInTheDocument()
  })

  it('puts each toast in the same live region it was in, so an update is announced and not swapped out', () => {
    const { rerender } = render(<ToastStack toasts={[]} onDismiss={() => {}} />)
    const status = screen.getByRole('status')
    const alert = screen.getByRole('alert')
    rerender(<ToastStack toasts={[info]} onDismiss={() => {}} />)
    rerender(<ToastStack toasts={[info, error]} onDismiss={() => {}} />)
    expect(screen.getByRole('status')).toBe(status)
    expect(screen.getByRole('alert')).toBe(alert)
  })

  it('has a Dismiss button on every toast', async () => {
    const onDismiss = vi.fn()
    render(<ToastStack toasts={[info, error]} onDismiss={onDismiss} />)
    const buttons = screen.getAllByRole('button', { name: 'Dismiss notification' })
    expect(buttons).toHaveLength(2)
    await userEvent.setup().click(buttons[0])
    expect(onDismiss).toHaveBeenCalledWith(1)
  })

  it('carries an action beside the message', async () => {
    const onClick = vi.fn()
    const onAction = vi.fn()
    render(<ToastStack toasts={[{ ...info, action: { label: 'Undo', onClick } }]} onDismiss={() => {}} onAction={onAction} />)
    await userEvent.setup().click(screen.getByRole('button', { name: 'Undo' }))
    expect(onAction).toHaveBeenCalledWith(expect.objectContaining({ id: 1 }))
  })

  it('shows a message that is not a string as written', () => {
    render(<ToastStack toasts={[{ ...info, message: <span>Limit <b>₹5,000</b></span> }]} onDismiss={() => {}} />)
    expect(screen.getByText('₹5,000')).toBeInTheDocument()
  })
})

describe('a toast leaves on its own', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('after its duration', () => {
    const onDismiss = vi.fn()
    render(<ToastStack toasts={[{ ...info, duration: 1000 }]} onDismiss={onDismiss} />)
    act(() => { vi.advanceTimersByTime(900) })
    expect(onDismiss).not.toHaveBeenCalled()
    act(() => { vi.advanceTimersByTime(200) })
    expect(onDismiss).toHaveBeenCalledWith(1)
  })

  it('and waits while the pointer is on it or focus is inside it', () => {
    const onDismiss = vi.fn()
    render(<ToastStack toasts={[{ ...info, duration: 1000 }]} onDismiss={onDismiss} />)
    const toast = screen.getByText('Saved').closest('[data-toast]')
    fireEvent.mouseEnter(toast)
    act(() => { vi.advanceTimersByTime(5000) })
    expect(onDismiss).not.toHaveBeenCalled()
    fireEvent.mouseLeave(toast)
    act(() => { vi.advanceTimersByTime(1100) })
    expect(onDismiss).toHaveBeenCalledTimes(1)
  })

  it('and waits while focus is inside', () => {
    const onDismiss = vi.fn()
    render(<ToastStack toasts={[{ ...info, duration: 1000 }]} onDismiss={onDismiss} />)
    const button = screen.getByRole('button', { name: 'Dismiss notification' })
    fireEvent.focus(button)
    act(() => { vi.advanceTimersByTime(5000) })
    expect(onDismiss).not.toHaveBeenCalled()
    fireEvent.blur(button)
    act(() => { vi.advanceTimersByTime(1100) })
    expect(onDismiss).toHaveBeenCalledTimes(1)
  })
})

describe('a toast while a modal dialog is open', () => {
  const undo = { ...info, action: { label: 'Undo', onClick: () => {} } }

  function Scene({ open = true, onClose = () => {}, onAction = () => {}, toasts = [undo] }) {
    return (
      <>
        <ToastStack toasts={toasts} onDismiss={() => {}} onAction={onAction} />
        <Dialog open={open} title="Confirm" onClose={onClose} footer={<button>Save</button>}>body</Dialog>
      </>
    )
  }

  it('is drawn inside the dialog, which is the only part of the page that is not inert, and goes back to the page when it closes', () => {
    const { rerender } = render(<Scene open={false} />)
    const stack = () => document.querySelector('[data-toast-stack]')
    expect(stack().parentElement).toBe(document.body)
    rerender(<Scene open />)
    expect(screen.getByRole('dialog')).toContainElement(stack())
    rerender(<Scene open={false} />)
    expect(stack().parentElement).toBe(document.body)
    expect(screen.getByRole('button', { name: 'Undo' })).toBeInTheDocument()
  })

  it('keeps its live regions and its toasts when it moves', () => {
    const { rerender } = render(<Scene open={false} />)
    const status = screen.getByRole('status')
    rerender(<Scene open />)
    expect(screen.getByRole('status')).toBe(status)
    expect(within(status).getByText('Saved')).toBeInTheDocument()
  })

  it('sits in the topmost dialog when two are open, and falls back to the one under it', () => {
    function Two({ second }) {
      return (
        <>
          <ToastStack toasts={[undo]} onDismiss={() => {}} onAction={() => {}} />
          <Dialog open title="First" onClose={() => {}}>a</Dialog>
          <Dialog open={second} title="Second" onClose={() => {}}>b</Dialog>
        </>
      )
    }
    const { rerender } = render(<Two second />)
    expect(screen.getByRole('dialog', { name: 'Second' })).toContainElement(document.querySelector('[data-toast-stack]'))
    rerender(<Two second={false} />)
    expect(screen.getByRole('dialog', { name: 'First' })).toContainElement(document.querySelector('[data-toast-stack]'))
  })

  it('can be used: its action runs, and the click does not count as a click on the backdrop', async () => {
    const onClose = vi.fn()
    const onAction = vi.fn()
    render(<Scene onClose={onClose} onAction={onAction} />)
    const button = screen.getByRole('button', { name: 'Undo' })
    fireEvent.mouseDown(button)
    fireEvent.click(button)
    expect(onAction).toHaveBeenCalledWith(expect.objectContaining({ id: 1 }))
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog')).toBeInTheDocument()
  })

  it('is reachable by Tab, and Tab wraps from its last button back to the dialog', async () => {
    const user = userEvent.setup()
    render(<Scene />)
    screen.getByRole('button', { name: 'Save' }).focus()
    await user.tab()
    expect(screen.getByRole('button', { name: 'Undo' })).toHaveFocus()
    await user.tab()
    expect(screen.getByRole('button', { name: 'Dismiss notification' })).toHaveFocus()
    await user.tab()
    expect(screen.getByRole('button', { name: 'Close' })).toHaveFocus()
  })

  it('is left in the page when the dialog is not open, as before', () => {
    render(<Scene open={false} />)
    expect(screen.getByRole('status').closest('dialog')).toBeNull()
  })
})
