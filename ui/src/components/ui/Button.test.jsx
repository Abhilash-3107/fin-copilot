import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Plus, Trash2 } from 'lucide-react'
import Button from './Button.jsx'
import IconButton from './IconButton.jsx'

afterEach(() => vi.restoreAllMocks())

describe('Button', () => {
  it('is a button that never submits a form unless told to', () => {
    const onSubmit = vi.fn(e => e.preventDefault())
    render(<form onSubmit={onSubmit}><Button>Plain</Button><Button type="submit">Send</Button></form>)
    expect(screen.getByRole('button', { name: 'Plain' })).toHaveAttribute('type', 'button')
    fireEvent.click(screen.getByRole('button', { name: 'Plain' }))
    expect(onSubmit).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    expect(onSubmit).toHaveBeenCalledTimes(1)
  })

  // The secondary button is a filled one now, so a disabled button is an outline: the two never look alike.
  it('draws a disabled button as an outline with no fill', () => {
    render(<Button disabled>Save</Button>)
    const { className } = screen.getByRole('button', { name: 'Save' })
    expect(className).toMatch(/disabled:bg-transparent/)
    expect(className).toMatch(/disabled:border-border-strong/)
  })

  // aria-disabled keeps the button in the Tab order; it still has to look unavailable. A button at work does not.
  it('draws an aria-disabled button like a disabled one, unless it is only busy', () => {
    render(<Button aria-disabled="true">Pick</Button>)
    const { className } = screen.getByRole('button', { name: 'Pick' })
    for (const look of ['border-border-strong', 'bg-transparent', 'text-muted', 'cursor-not-allowed']) {
      expect(className).toContain(`aria-disabled:not-aria-busy:${look}`)
    }
  })

  it('is 44px high by default, with the accent fill and semibold label on the primary', () => {
    render(<><Button variant="primary">Go</Button><Button>Other</Button></>)
    const primary = screen.getByRole('button', { name: 'Go' })
    expect(primary).toHaveClass('h-11', 'bg-accent', 'text-on-accent', 'font-semibold')
    expect(screen.getByRole('button', { name: 'Other' })).toHaveClass('h-11', 'bg-raised', 'font-medium')
  })

  it('runs onClick, and not when disabled', async () => {
    const user = userEvent.setup()
    const onClick = vi.fn()
    const { rerender } = render(<Button onClick={onClick}>Save</Button>)
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(onClick).toHaveBeenCalledTimes(1)
    rerender(<Button onClick={onClick} disabled>Save</Button>)
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it('keeps its label and says it is busy while loading, and ignores clicks and submits', async () => {
    const user = userEvent.setup()
    const onClick = vi.fn()
    const onSubmit = vi.fn(e => e.preventDefault())
    render(<form onSubmit={onSubmit}><Button type="submit" loading onClick={onClick}>Save</Button></form>)
    const button = screen.getByRole('button', { name: 'Save' })
    expect(button).toHaveAttribute('aria-busy', 'true')
    expect(button).toHaveAttribute('aria-disabled', 'true')
    // Not `disabled`: a keyboard user's focus stays on the button while it works.
    expect(button).not.toBeDisabled()
    await user.click(button)
    button.focus()
    await user.keyboard('{Enter}')
    expect(onClick).not.toHaveBeenCalled()
    expect(onSubmit).not.toHaveBeenCalled()
    expect(button).toHaveFocus()
  })

  it('is not busy by default', () => {
    render(<Button>Save</Button>)
    expect(screen.getByRole('button', { name: 'Save' })).not.toHaveAttribute('aria-busy')
  })

  it('draws an icon beside the label without adding to its name', () => {
    render(<Button icon={Plus}>Add person</Button>)
    const button = screen.getByRole('button', { name: 'Add person' })
    expect(button.querySelector('svg')).toHaveAttribute('aria-hidden', 'true')
  })

  it('takes every variant and size', () => {
    for (const variant of ['primary', 'secondary', 'ghost', 'danger']) {
      for (const size of ['sm', 'md']) {
        const { unmount } = render(<Button variant={variant} size={size}>{variant}{size}</Button>)
        expect(screen.getByRole('button', { name: `${variant}${size}` })).toBeInTheDocument()
        unmount()
      }
    }
  })

  it('can render as a link and keeps the link semantics', () => {
    render(<Button as="a" href="/settings">Settings</Button>)
    const link = screen.getByRole('link', { name: 'Settings' })
    expect(link).toHaveAttribute('href', '/settings')
    expect(link).not.toHaveAttribute('type')
  })

  it('passes other attributes and a ref through', () => {
    const ref = { current: null }
    render(<Button ref={ref} data-autofocus aria-describedby="x">Go</Button>)
    expect(ref.current).toBe(screen.getByRole('button', { name: 'Go' }))
    expect(ref.current).toHaveAttribute('data-autofocus')
    expect(ref.current).toHaveAttribute('aria-describedby', 'x')
  })
})

describe('IconButton', () => {
  it('is named by its label and draws the icon as decoration', () => {
    render(<IconButton icon={Trash2} label="Delete Priya" />)
    const button = screen.getByRole('button', { name: 'Delete Priya' })
    expect(button).toHaveAttribute('type', 'button')
    expect(button.querySelector('svg')).toHaveAttribute('aria-hidden', 'true')
  })

  it('runs onClick', async () => {
    const onClick = vi.fn()
    render(<IconButton icon={Trash2} label="Delete" onClick={onClick} />)
    await userEvent.setup().click(screen.getByRole('button', { name: 'Delete' }))
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it('reports a missing label, because an icon alone names nothing', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    render(<IconButton icon={Trash2} />)
    expect(error).toHaveBeenCalledWith(expect.stringContaining('IconButton needs a label'))
  })

  it('grows its hit area to 44px on a coarse pointer without growing the icon', () => {
    render(<IconButton icon={Trash2} label="Delete" />)
    const button = screen.getByRole('button', { name: 'Delete' })
    expect(button.className).toMatch(/pointer-coarse:after:size-11/)
    // The visual is the 32 or 44px square, not the hit area.
    expect(button).toHaveClass('size-11')
  })

  it('is 32px at size sm', () => {
    render(<IconButton icon={Trash2} label="Delete" size="sm" />)
    expect(screen.getByRole('button', { name: 'Delete' })).toHaveClass('size-8')
  })

  it('stays focusable while loading, like Button', () => {
    render(<IconButton icon={Trash2} label="Delete" loading />)
    expect(screen.getByRole('button', { name: 'Delete' })).toHaveAttribute('aria-busy', 'true')
  })
})
