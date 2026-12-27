import { beforeEach, describe, expect, it } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import PanelEdge, { usePanelWidth } from './PanelEdge.jsx'

function Panel() {
  const size = usePanelWidth()
  return <PanelEdge {...size} />
}
const edge = () => screen.getByRole('separator', { name: 'Width of Ask Solon' })
const width = () => Number(edge().getAttribute('aria-valuenow'))
const windowOf = to => { window.innerWidth = to; fireEvent(window, new Event('resize')) }
const drag = (from, to) => {
  fireEvent.pointerDown(edge(), { button: 0, clientX: from, pointerId: 1 })
  fireEvent.pointerMove(edge(), { clientX: to, pointerId: 1 })
  fireEvent.pointerUp(edge(), { clientX: to, pointerId: 1 })
}

// jsdom has no pointer events.
window.PointerEvent ??= class extends MouseEvent {}

beforeEach(() => {
  localStorage.clear()
  window.innerWidth = 1440
  Element.prototype.setPointerCapture = () => {}
})

describe('the edge of the Ask Solon panel', () => {
  it('follows the pointer, and is as wide the next time', () => {
    const { unmount } = render(<Panel />)
    expect(width()).toBe(380)
    drag(1060, 960)
    expect(width()).toBe(480)
    unmount()
    render(<Panel />)
    expect(width()).toBe(480)
  })

  it('leaves room for the page, and never gets too narrow to read', () => {
    render(<Panel />)
    drag(1060, 0)
    expect(width()).toBe(780)
    drag(660, 1430)
    expect(width()).toBe(320)
  })

  it('gives way in a smaller window, and takes its width back in a larger one', () => {
    render(<Panel />)
    drag(1060, 700)
    expect(width()).toBe(740)
    windowOf(1000)
    expect(width()).toBe(600)
    windowOf(1440)
    expect(width()).toBe(740)
  })

  it('is moved with the arrow keys, and starts over on Enter or a double click', async () => {
    render(<Panel />)
    await userEvent.tab()
    expect(edge()).toHaveFocus()
    await userEvent.keyboard('{ArrowLeft}{ArrowLeft}')
    expect(width()).toBe(412)
    await userEvent.keyboard('{ArrowRight}')
    expect(width()).toBe(396)
    await userEvent.keyboard('{Enter}')
    expect(width()).toBe(380)
    await userEvent.keyboard('{End}')
    fireEvent.doubleClick(edge())
    expect(width()).toBe(380)
    expect(localStorage.getItem('fc-chat-panel-width')).toBeNull()
  })

  it('only follows the main button, and a stored width that is no number is not used', () => {
    localStorage.setItem('fc-chat-panel-width', 'wide')
    render(<Panel />)
    fireEvent.pointerDown(edge(), { button: 2, clientX: 1060, pointerId: 1 })
    fireEvent.pointerMove(edge(), { clientX: 900, pointerId: 1 })
    expect(width()).toBe(380)
  })
})
