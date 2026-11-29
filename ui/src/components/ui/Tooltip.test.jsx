import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, act } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import Tooltip from './Tooltip.jsx'
import Legacy from '../Tooltip.jsx'
import { Dialog } from './Dialog.jsx'

describe('Tooltip', () => {
  beforeEach(() => vi.useFakeTimers({ shouldAdvanceTime: true }))
  afterEach(() => vi.useRealTimers())

  it('shows after a short hover and goes when the pointer leaves', () => {
    render(<Tooltip content="Hide all amounts"><button aria-label="Privacy">P</button></Tooltip>)
    const button = screen.getByRole('button', { name: 'Privacy' })
    fireEvent.mouseEnter(button)
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
    act(() => { vi.advanceTimersByTime(400) })
    expect(screen.getByRole('tooltip')).toHaveTextContent('Hide all amounts')
    fireEvent.mouseLeave(button)
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
  })

  it('does not show for a hover that ends before the delay', () => {
    render(<Tooltip content="Hint"><button>X</button></Tooltip>)
    const button = screen.getByRole('button', { name: 'X' })
    fireEvent.mouseEnter(button)
    act(() => { vi.advanceTimersByTime(100) })
    fireEvent.mouseLeave(button)
    act(() => { vi.advanceTimersByTime(500) })
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
  })

  it('shows at once on keyboard focus and describes the control it is on', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    render(<Tooltip content="Show all amounts"><button aria-label="Privacy">P</button></Tooltip>)
    await user.tab()
    const button = screen.getByRole('button', { name: 'Privacy' })
    expect(button).toHaveFocus()
    expect(screen.getByRole('tooltip')).toHaveTextContent('Show all amounts')
    expect(button).toHaveAccessibleDescription('Show all amounts')
  })

  it('goes on blur', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    render(<Tooltip content="Hint"><button>X</button></Tooltip>)
    await user.tab()
    expect(screen.getByRole('tooltip')).toBeInTheDocument()
    await user.tab()
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
  })

  it('goes on Escape without taking the key from anyone else', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    render(<Tooltip content="Hint"><button>X</button></Tooltip>)
    await user.tab()
    expect(screen.getByRole('tooltip')).toBeInTheDocument()
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
  })

  it('inside a dialog, Escape closes the tooltip first and the dialog on the next press', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    const onClose = vi.fn()
    const pageEscape = vi.fn()
    window.addEventListener('keydown', pageEscape)
    render(
      <Dialog open title="Edit" onClose={onClose}>
        <Tooltip content="Hint"><button data-autofocus>X</button></Tooltip>
      </Dialog>,
    )
    // The dialog puts focus on the marked button, which shows its tooltip.
    expect(screen.getByRole('button', { name: 'X' })).toHaveFocus()
    expect(screen.getByRole('tooltip')).toBeInTheDocument()
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
    expect(onClose).not.toHaveBeenCalled()
    expect(pageEscape).not.toHaveBeenCalled()
    await user.keyboard('{Escape}')
    expect(onClose).toHaveBeenCalledTimes(1)
    window.removeEventListener('keydown', pageEscape)
  })

  it('keeps the control own name: the tooltip adds a description and never replaces the name', () => {
    render(<Tooltip content="Delete this person"><button aria-label="Delete Priya">x</button></Tooltip>)
    fireEvent.focus(screen.getByRole('button'))
    expect(screen.getByRole('button', { name: 'Delete Priya' })).toHaveAccessibleDescription('Delete this person')
  })

  it('keeps a description the child already had', () => {
    render(
      <>
        <p id="own">Own description</p>
        <Tooltip content="From tooltip"><button aria-describedby="own">x</button></Tooltip>
      </>,
    )
    fireEvent.focus(screen.getByRole('button'))
    expect(screen.getByRole('button')).toHaveAccessibleDescription('Own description From tooltip')
  })

  it('wraps content that is not one element and describes the wrapper', () => {
    render(<Tooltip content="What Kept means" focusable>Kept</Tooltip>)
    const wrapper = screen.getByText('Kept')
    expect(wrapper).toHaveAttribute('tabindex', '0')
    fireEvent.focus(wrapper)
    expect(wrapper).toHaveAccessibleDescription('What Kept means')
  })

  it('is not focusable unless asked', () => {
    render(<Tooltip content="x">Plain</Tooltip>)
    expect(screen.getByText('Plain')).not.toHaveAttribute('tabindex')
  })

  it('lands in the body, not inside a clipping parent', () => {
    const { container } = render(<div style={{ overflow: 'hidden' }}><Tooltip content="Hint"><button>X</button></Tooltip></div>)
    fireEvent.focus(screen.getByRole('button'))
    expect(container.querySelector('[role="tooltip"]')).toBeNull()
    expect(document.body.querySelector('[role="tooltip"]')).not.toBeNull()
  })

  it('is importable from its old path', () => {
    expect(Legacy).toBe(Tooltip)
  })
})
