import { useLayoutEffect, useRef } from 'react'
import { cx } from '../ui/cx.js'

// Room kept between what opens and the top of what would cut it off.
const CLEAR = 16

// Where the screen around it begins to clip: under a banner, not at the top of the window.
function ceiling(el) {
  let top = 0
  for (let up = el.parentElement; up; up = up.parentElement) {
    const { overflowY } = getComputedStyle(up)
    if (overflowY && overflowY !== 'visible') top = Math.max(top, up.getBoundingClientRect().top)
  }
  return top
}

/**
 * A small non-modal dialog above the message box, opened by the button `trigger`. Escape,
 * a press outside and the keyboard leaving close it. Its place is the nearest positioned
 * element around it.
 */
export default function Popover({ label, trigger, onClose, className, children }) {
  const box = useRef(null)
  const close = useRef(onClose)
  close.current = onClose

  useLayoutEffect(() => {
    const el = box.current
    const under = el.offsetParent?.getBoundingClientRect().top
    if (under) el.style.maxHeight = `${Math.max(160, under - ceiling(el) - CLEAR)}px`
    el.focus({ preventScroll: true })
  }, [])

  // A layout effect, so a closing one stops listening before the next takes the keyboard.
  useLayoutEffect(() => {
    const outside = event => !box.current.contains(event.target) && !trigger.current?.contains(event.target)
    const press = event => { if (outside(event)) close.current() }
    const moved = event => { if (outside(event)) close.current() }
    document.addEventListener('pointerdown', press)
    document.addEventListener('focusin', moved)
    return () => {
      document.removeEventListener('pointerdown', press)
      document.removeEventListener('focusin', moved)
    }
  }, [trigger])

  function onKeyDown(event) {
    if (event.key !== 'Escape') return
    // The panel around it stays open.
    event.stopPropagation()
    event.preventDefault()
    close.current()
    trigger.current?.focus()
  }

  return (
    <div
      ref={box}
      role="dialog"
      aria-label={label}
      tabIndex={-1}
      onKeyDown={onKeyDown}
      className={cx(
        'absolute bottom-[calc(100%+0.5rem)] z-dropdown overflow-y-auto rounded-panel border border-rule bg-surface text-left text-ink shadow-popover focus:outline-none motion-safe:animate-fade',
        className,
      )}
    >
      {children}
    </div>
  )
}
