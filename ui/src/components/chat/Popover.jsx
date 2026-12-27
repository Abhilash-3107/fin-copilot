import { useLayoutEffect, useRef } from 'react'
import { cx } from '../ui/cx.js'

// Room kept between what opens and the edge of what would cut it off, and between it and its button.
const CLEAR = 16
const GAP = 4

// Where the screen around it begins and ends to clip: under a banner, not at the top of the window.
function edges(el) {
  let top = 0
  let bottom = window.innerHeight
  for (let up = el.parentElement; up; up = up.parentElement) {
    const { overflowY } = getComputedStyle(up)
    if (!overflowY || overflowY === 'visible') continue
    const rect = up.getBoundingClientRect()
    top = Math.max(top, rect.top)
    bottom = Math.min(bottom, rect.bottom)
  }
  return { top, bottom }
}

// Under its button, or false where it does not fit there whole.
function placeUnder(el, button, around, floor) {
  const from = button.getBoundingClientRect()
  if (from.bottom + GAP + el.offsetHeight + CLEAR > floor) return false
  const frame = around.getBoundingClientRect()
  const left = Math.min(from.left - frame.left - around.clientLeft, around.clientWidth - el.offsetWidth)
  Object.assign(el.style, {
    top: `${from.bottom - frame.top - around.clientTop + GAP}px`,
    bottom: 'auto',
    left: `${Math.max(0, left)}px`,
  })
  return true
}

/**
 * A small non-modal dialog above the message box, opened by the button `trigger`. With
 * `under` it opens below its button wherever there is room, as in a new chat. Escape, a
 * press outside and the keyboard leaving close it. Its place is the nearest positioned
 * element around it.
 */
export default function Popover({ label, trigger, onClose, under = false, className, children }) {
  const box = useRef(null)
  const close = useRef(onClose)
  close.current = onClose

  useLayoutEffect(() => {
    const el = box.current
    const around = el.offsetParent
    const { top, bottom } = edges(el)
    if (around && !(under && placeUnder(el, trigger.current, around, bottom))) {
      el.style.maxHeight = `${Math.max(160, around.getBoundingClientRect().top - top - CLEAR)}px`
    }
    el.focus({ preventScroll: true })
  }, [under, trigger])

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
