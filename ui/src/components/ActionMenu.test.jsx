import { describe, it, expect, vi, afterEach } from 'vitest'
import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import ActionMenu from './ActionMenu.jsx'

function setup() {
  const onRename = vi.fn()
  const onDelete = vi.fn()
  render(
    <>
      <ActionMenu
        label="More for Kotak"
        items={[
          { label: 'Rename', onSelect: onRename },
          { label: 'Delete', onSelect: onDelete, danger: true },
        ]}
      />
      <p>outside</p>
    </>,
  )
  return { onRename, onDelete, user: userEvent.setup(), button: () => screen.getByRole('button', { name: 'More for Kotak' }) }
}

describe('ActionMenu', () => {
  it('is closed until opened, and says so to a screen reader', async () => {
    const { user, button } = setup()
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    expect(button()).toHaveAttribute('aria-haspopup', 'menu')
    expect(button()).toHaveAttribute('aria-expanded', 'false')
    await user.click(button())
    expect(screen.getByRole('menu', { name: 'More for Kotak' })).toBeInTheDocument()
    expect(button()).toHaveAttribute('aria-expanded', 'true')
  })

  it('puts focus on the first item and moves with the arrow keys, wrapping', async () => {
    const { user, button } = setup()
    await user.click(button())
    expect(screen.getByRole('menuitem', { name: 'Rename' })).toHaveFocus()
    await user.keyboard('{ArrowDown}')
    expect(screen.getByRole('menuitem', { name: 'Delete' })).toHaveFocus()
    await user.keyboard('{ArrowDown}')
    expect(screen.getByRole('menuitem', { name: 'Rename' })).toHaveFocus()
    await user.keyboard('{ArrowUp}')
    expect(screen.getByRole('menuitem', { name: 'Delete' })).toHaveFocus()
    await user.keyboard('{Home}')
    expect(screen.getByRole('menuitem', { name: 'Rename' })).toHaveFocus()
    await user.keyboard('{End}')
    expect(screen.getByRole('menuitem', { name: 'Delete' })).toHaveFocus()
  })

  it('runs the chosen item with Enter, closes, and hands focus back to the button', async () => {
    const { user, button, onRename, onDelete } = setup()
    await user.click(button())
    await user.keyboard('{Enter}')
    expect(onRename).toHaveBeenCalledTimes(1)
    expect(onDelete).not.toHaveBeenCalled()
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    expect(button()).toHaveFocus()
  })

  it('closes on Escape and returns focus to the button', async () => {
    const { user, button } = setup()
    await user.click(button())
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    expect(button()).toHaveFocus()
  })

  it('closes on Tab and on a click outside, without running anything', async () => {
    const { user, button, onRename, onDelete } = setup()
    await user.click(button())
    await user.keyboard('{Tab}')
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    await user.click(button())
    await user.click(screen.getByText('outside'))
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    expect(onRename).not.toHaveBeenCalled()
    expect(onDelete).not.toHaveBeenCalled()
  })

  it('closes when the button is pressed again', async () => {
    const { user, button } = setup()
    await user.click(button())
    await user.click(button())
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  })

  describe('placement', () => {
    const realRect = Element.prototype.getBoundingClientRect
    const realHeight = Object.getOwnPropertyDescriptor(window, 'innerHeight')
    const realWidth = Object.getOwnPropertyDescriptor(window, 'innerWidth')
    afterEach(() => {
      Element.prototype.getBoundingClientRect = realRect
      Object.defineProperty(window, 'innerHeight', realHeight)
      Object.defineProperty(window, 'innerWidth', realWidth)
    })

    // jsdom has no layout: say where the button is and how tall the menu is.
    function layout({ button, viewport = [1440, 768], menuHeight = 80 }) {
      Object.defineProperty(window, 'innerWidth', { value: viewport[0], configurable: true })
      Object.defineProperty(window, 'innerHeight', { value: viewport[1], configurable: true })
      Element.prototype.getBoundingClientRect = function rect() {
        if (this.getAttribute('role') === 'menu') return { top: 0, left: 0, right: 176, bottom: menuHeight, width: 176, height: menuHeight }
        if (this.tagName === 'BUTTON' && this.getAttribute('aria-haspopup')) {
          const [top, right] = button
          return { top, bottom: top + 24, left: right - 24, right, width: 24, height: 24 }
        }
        return realRect.call(this)
      }
    }
    const menuStyle = () => screen.getByRole('menu').style

    it('opens below the button when there is room', async () => {
      layout({ button: [100, 1000] })
      const { user, button } = setup()
      await user.click(button())
      expect(menuStyle().top).toBe('128px')
      expect(menuStyle().left).toBe('824px')
    })

    it('flips above the button when it would run off the bottom of the window', async () => {
      layout({ button: [720, 1000] })
      const { user, button } = setup()
      await user.click(button())
      // 720 - 4 gap - 80 tall
      expect(menuStyle().top).toBe('636px')
    })

    it('stays inside the window at the left edge', async () => {
      layout({ button: [100, 60] })
      const { user, button } = setup()
      await user.click(button())
      expect(menuStyle().left).toBe('8px')
    })

    it('stays inside the window at the right edge', async () => {
      layout({ button: [100, 1440], viewport: [1440, 768] })
      const { user, button } = setup()
      await user.click(button())
      // right-aligned to the button would end at 1440; keep an 8px margin.
      expect(menuStyle().left).toBe(`${1440 - 176 - 8}px`)
    })
  })

  it('shows hover and a visible focus ring, on the button and on every item', async () => {
    const { user, button } = setup()
    // The button is the kit's icon button: it hovers, and keeps the global focus ring (it never turns it off).
    expect(button().className).toContain('hover:bg-')
    expect(button().className).not.toContain('outline-none')
    await user.click(button())
    for (const item of screen.getAllByRole('menuitem')) {
      expect(item.className).toContain('hover:bg-')
      expect(item.className).toContain('focus:outline-accent')
    }
  })

  describe('focus never scrolls the page', () => {
    // Focusing an element scrolls it into view unless told not to. A page that
    // scrolls under an open menu closes it, so a button near the bottom of the window
    // would close its own menu the moment it took focus. jsdom does not scroll, so
    // this focus() stand-in does what a browser does: it fires a scroll event when
    // it is not given preventScroll.
    afterEach(() => vi.restoreAllMocks())

    function scrollOnFocus() {
      const real = HTMLElement.prototype.focus
      return vi.spyOn(HTMLElement.prototype, 'focus').mockImplementation(function focus(options) {
        if (!options?.preventScroll) window.dispatchEvent(new Event('scroll'))
        return real.call(this, options)
      })
    }

    it('stays open when its first item takes focus', async () => {
      const spy = scrollOnFocus()
      const { user, button } = setup()
      await user.click(button())
      expect(screen.getByRole('menu')).toBeInTheDocument()
      expect(screen.getByRole('menuitem', { name: 'Rename' })).toHaveFocus()
      // (The click's own focus on the button is the test library's, not the menu's.)
      const itemFocus = spy.mock.calls.filter((_, i) => spy.mock.contexts[i].getAttribute('role') === 'menuitem')
      expect(itemFocus).toHaveLength(1)
      expect(itemFocus[0][0]).toEqual({ preventScroll: true })
    })

    it('gives focus back to its button without scrolling', async () => {
      const spy = scrollOnFocus()
      const { user, button } = setup()
      await user.click(button())
      spy.mockClear()
      await user.keyboard('{Escape}')
      expect(button()).toHaveFocus()
      expect(spy).toHaveBeenCalledTimes(1)
      expect(spy).toHaveBeenCalledWith({ preventScroll: true })
    })
  })

  describe('scrolling', () => {
    // A scroll event arrives a frame after the scroll. The menu closes when the scroll moved
    // its button, and stays open when it did not (the scroll began before the menu opened).
    afterEach(() => vi.restoreAllMocks())

    function buttonAt(position) {
      const real = Element.prototype.getBoundingClientRect
      vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function rect() {
        if (this.tagName === 'BUTTON' && this.getAttribute('aria-haspopup')) {
          return { top: position.top, bottom: position.top + 24, left: 900, right: 924, width: 24, height: 24 }
        }
        return real.call(this)
      })
    }

    it('closes when the page scrolls the button away', async () => {
      const position = { top: 300 }
      buttonAt(position)
      const { user, button } = setup()
      await user.click(button())
      expect(screen.getByRole('menu')).toBeInTheDocument()
      position.top = 220
      act(() => { window.dispatchEvent(new Event('scroll')) })
      expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    })

    it('stays open for a scroll that left the button where it was', async () => {
      buttonAt({ top: 300 })
      const { user, button } = setup()
      await user.click(button())
      act(() => { window.dispatchEvent(new Event('scroll')) })
      expect(screen.getByRole('menu')).toBeInTheDocument()
    })
  })

  it('hands its button to a caller that needs to return focus to it', async () => {
    const seen = vi.fn()
    render(<ActionMenu label="More" items={[{ label: 'Rename', onSelect: () => {} }]} triggerRef={seen} />)
    expect(seen).toHaveBeenCalledWith(screen.getByRole('button', { name: 'More' }))
  })
})
