import { StrictMode, useState } from 'react'
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, within, fireEvent } from '@testing-library/react'
import { Dialog, Drawer } from './Dialog.jsx'

afterEach(() => vi.restoreAllMocks())

function Harness({ children }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button onClick={() => setOpen(true)}>Open it</button>
      {children(open, () => setOpen(false))}
    </>
  )
}

describe('Dialog', () => {
  it('is a modal dialog on a native dialog element, named by an h2 title', () => {
    const show = vi.spyOn(HTMLDialogElement.prototype, 'showModal')
    render(<Dialog open title="Add a person" onClose={() => {}}><input aria-label="Name" /></Dialog>)
    const dialog = screen.getByRole('dialog', { name: 'Add a person' })
    expect(dialog.tagName).toBe('DIALOG')
    expect(dialog).toHaveAttribute('aria-modal', 'true')
    expect(show).toHaveBeenCalledTimes(1)
    expect(within(dialog).getByRole('heading', { level: 2, name: 'Add a person' })).toBeInTheDocument()
    expect(within(dialog).getByLabelText('Name')).toBeInTheDocument()
  })

  it('renders nothing while closed', () => {
    render(<Dialog open={false} title="Hidden" onClose={() => {}}>x</Dialog>)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.queryByText('x')).not.toBeInTheDocument()
  })

  it('opens once under StrictMode', () => {
    render(<StrictMode><Dialog open title="Once" onClose={() => {}}>x</Dialog></StrictMode>)
    expect(screen.getByRole('dialog', { name: 'Once' })).toBeInTheDocument()
  })

  it('has a Close button that closes it, unless it is not closable', () => {
    const onClose = vi.fn()
    const { rerender } = render(<Dialog open title="T" onClose={onClose}>x</Dialog>)
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(onClose).toHaveBeenCalledTimes(1)
    rerender(<Dialog open title="T" onClose={onClose} closable={false}>x</Dialog>)
    expect(screen.queryByRole('button', { name: 'Close' })).not.toBeInTheDocument()
  })

  it('shows a footer under the body', () => {
    render(<Dialog open title="T" onClose={() => {}} footer={<button>Save</button>}>body</Dialog>)
    expect(screen.getByRole('button', { name: 'Save' })).toBeInTheDocument()
  })

  it('passes a class to the panel, for a width other than its size', () => {
    render(<Dialog open title="T" onClose={() => {}} className="w-[40rem]">x</Dialog>)
    expect(screen.getByRole('dialog')).toHaveClass('w-[40rem]')
  })

  it('closes on Escape from the keyboard, once', () => {
    const onClose = vi.fn()
    render(<Dialog open title="T" onClose={onClose}><input aria-label="Name" /></Dialog>)
    fireEvent.keyDown(screen.getByLabelText('Name'), { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('treats the browser\'s own cancel (Escape without a key event) as a close, and keeps the dialog open for React to close', () => {
    const onClose = vi.fn()
    render(<Dialog open title="T" onClose={onClose}>x</Dialog>)
    const cancel = new Event('cancel', { cancelable: true })
    screen.getByRole('dialog').dispatchEvent(cancel)
    expect(cancel.defaultPrevented).toBe(true)
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('dialog')).toBeInTheDocument()
  })

  it('treats the browser closing it by itself as a close', () => {
    const onClose = vi.fn()
    render(<Dialog open title="T" onClose={onClose}>x</Dialog>)
    screen.getByRole('dialog').close()
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('does not report its own unmount as a close', () => {
    const onClose = vi.fn()
    const { unmount } = render(<Dialog open title="T" onClose={onClose}>x</Dialog>)
    unmount()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('closes on a click on the backdrop and not on a click inside', () => {
    const onClose = vi.fn()
    render(<Dialog open title="T" onClose={onClose}><button>Inside</button></Dialog>)
    const dialog = screen.getByRole('dialog')
    fireEvent.click(screen.getByRole('button', { name: 'Inside' }))
    expect(onClose).not.toHaveBeenCalled()
    fireEvent.mouseDown(dialog)
    fireEvent.click(dialog)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('does not close when a drag that began inside ends on the backdrop', () => {
    const onClose = vi.fn()
    render(<Dialog open title="T" onClose={onClose}><button>Inside</button></Dialog>)
    fireEvent.mouseDown(screen.getByRole('button', { name: 'Inside' }))
    fireEvent.click(screen.getByRole('dialog'))
    expect(onClose).not.toHaveBeenCalled()
  })

  it('can refuse to close on the backdrop', () => {
    const onClose = vi.fn()
    render(<Dialog open title="T" onClose={onClose} dismissOnBackdrop={false}>x</Dialog>)
    const dialog = screen.getByRole('dialog')
    fireEvent.mouseDown(dialog)
    fireEvent.click(dialog)
    expect(onClose).not.toHaveBeenCalled()
  })

  it('moves focus in, to the marked field, and back to the opener on close', () => {
    render(
      <Harness>
        {(open, close) => <Dialog open={open} title="T" onClose={close}><input aria-label="Name" data-autofocus /></Dialog>}
      </Harness>,
    )
    const opener = screen.getByRole('button', { name: 'Open it' })
    opener.focus()
    fireEvent.click(opener)
    expect(screen.getByLabelText('Name')).toHaveFocus()
    fireEvent.keyDown(screen.getByLabelText('Name'), { key: 'Escape' })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(opener).toHaveFocus()
  })

  it('takes focus itself when it has no field, without a ring round the whole panel', () => {
    render(<Dialog open title="T" onClose={() => {}}><button>Inside</button></Dialog>)
    const dialog = screen.getByRole('dialog')
    expect(dialog).toHaveFocus()
    expect(dialog.className).toContain('focus:outline-none')
  })

  it('locks the page from scrolling while open and lets go when the last one closes', () => {
    document.documentElement.style.overflow = ''
    const { rerender } = render(
      <>
        <Dialog open title="One" onClose={() => {}}>x</Dialog>
        <Dialog open title="Two" onClose={() => {}}>y</Dialog>
      </>,
    )
    expect(document.documentElement.style.overflow).toBe('hidden')
    rerender(
      <>
        <Dialog open title="One" onClose={() => {}}>x</Dialog>
        <Dialog open={false} title="Two" onClose={() => {}}>y</Dialog>
      </>,
    )
    expect(document.documentElement.style.overflow).toBe('hidden')
    rerender(<Dialog open={false} title="One" onClose={() => {}}>x</Dialog>)
    expect(document.documentElement.style.overflow).toBe('')
  })

  it('puts back the overflow the page had before', () => {
    document.documentElement.style.overflow = 'scroll'
    const { unmount } = render(<Dialog open title="T" onClose={() => {}}>x</Dialog>)
    unmount()
    expect(document.documentElement.style.overflow).toBe('scroll')
    document.documentElement.style.overflow = ''
  })
})

describe('Drawer', () => {
  // The shape and the side are passed to cx as a list; joined with a comma, the last class of
  // one and the first of the next were both lost, and a right drawer opened on the left.
  it.each([
    ['right', ['border-border', 'ml-auto']],
    ['left', ['border-border', 'mr-auto']],
    ['bottom', ['pb-[env(safe-area-inset-bottom)]', 'animate-drawer-bottom']],
  ])('keeps every class of a drawer on the %s', (side, classes) => {
    render(<Drawer open side={side} title="T" onClose={() => {}}>x</Drawer>)
    expect(screen.getByRole('dialog')).toHaveClass(...classes)
  })

  it('keeps the width of a dialog', () => {
    render(<Dialog open size="lg" title="T" onClose={() => {}}>x</Dialog>)
    expect(screen.getByRole('dialog')).toHaveClass('border-border', 'w-[40rem]')
  })

  it('is a modal dialog on the same base, named by its title', () => {
    const show = vi.spyOn(HTMLDialogElement.prototype, 'showModal')
    render(<Drawer open title="Annotate payment" onClose={() => {}}><input aria-label="Note" /></Drawer>)
    const drawer = screen.getByRole('dialog', { name: 'Annotate payment' })
    expect(drawer.tagName).toBe('DIALOG')
    expect(drawer).toHaveAttribute('aria-modal', 'true')
    expect(show).toHaveBeenCalledTimes(1)
  })

  it('comes from the right unless told otherwise', () => {
    const { rerender } = render(<Drawer open title="T" onClose={() => {}}>x</Drawer>)
    expect(screen.getByRole('dialog')).toHaveAttribute('data-side', 'right')
    rerender(<Drawer open title="T" onClose={() => {}} side="left">x</Drawer>)
    expect(screen.getByRole('dialog')).toHaveAttribute('data-side', 'left')
  })

  it('is out of the page, links and all, while closed', () => {
    render(<Drawer open={false} title="Menu" side="left" onClose={() => {}}><a href="#/x">Dashboard</a></Drawer>)
    expect(screen.queryByRole('link')).not.toBeInTheDocument()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('closes on Escape and the Close button', () => {
    const onClose = vi.fn()
    render(<Drawer open title="T" onClose={onClose}>x</Drawer>)
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(onClose).toHaveBeenCalledTimes(2)
  })

  it('can hide its visible title and still be named by it', () => {
    render(<Drawer open title="Menu" hideTitle onClose={() => {}}>x</Drawer>)
    expect(screen.getByRole('dialog', { name: 'Menu' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Menu' })).toHaveClass('sr-only')
  })
})

describe('the backdrop and a double click', () => {
  it('ignores the second click', () => {
    const onClose = vi.fn()
    render(<Dialog open title="T" onClose={onClose}>body</Dialog>)
    const dialog = screen.getByRole('dialog')
    fireEvent.mouseDown(dialog)
    fireEvent.click(dialog, { detail: 2 })
    expect(onClose).not.toHaveBeenCalled()
    fireEvent.mouseDown(dialog)
    fireEvent.click(dialog, { detail: 1 })
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})
