import { Children, cloneElement, isValidElement, useCallback, useEffect, useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { DISMISS_TOOLTIP } from '../../lib/useDialog.js'

/**
 * A short explanation of a control or a term, shown on hover and on keyboard focus.
 *
 *   <Tooltip content="Hide all amounts (Shift+P)"><IconButton ... label="Hide amounts" /></Tooltip>
 *
 * - content: the text. Keep it to a sentence or two.
 * - position: 'top' (default), 'bottom', 'left' or 'right'. It flips to the other
 *   side when there is no room.
 * - delay: ms before a hover shows it (300). Keyboard focus shows it at once.
 * - focusable: make the wrapped content a tab stop, for a plain word or figure that
 *   explains itself ("Kept"). Leave it off around a button or link, which is
 *   already focusable.
 * - className: classes for the wrapper (inline-flex by default).
 *
 * It describes, it never names: the control inside keeps its own accessible name,
 * and the tooltip's text is added as its description (aria-describedby) while shown.
 * A tooltip is never the only place an icon button's name lives, and never the only
 * place essential information lives (touch screens cannot hover). Escape dismisses
 * it without taking the key from anything else (inside a dialog it closes the
 * tooltip first and the dialog on the next press).
 *
 * The bubble is drawn in <body>, or inside the dialog the trigger sits in (a
 * dialog's top layer would otherwise cover it).
 */
const GAP = 8
const NEEDS = { top: 56, bottom: 56, left: 260, right: 260 }
const OPPOSITE = { top: 'bottom', bottom: 'top', left: 'right', right: 'left' }

function roomOn(side, rect) {
  if (side === 'top') return rect.top
  if (side === 'bottom') return window.innerHeight - rect.bottom
  if (side === 'left') return rect.left
  return window.innerWidth - rect.right
}

function chooseSide(position, rect) {
  const other = OPPOSITE[position]
  return roomOn(position, rect) < NEEDS[position] && roomOn(other, rect) > roomOn(position, rect) ? other : position
}

function place(rect, side) {
  const midX = rect.left + rect.width / 2
  const midY = rect.top + rect.height / 2
  if (side === 'bottom') return { top: rect.bottom + GAP, left: midX, transform: 'translateX(-50%)' }
  if (side === 'left') return { top: midY, left: rect.left - GAP, transform: 'translateX(-100%) translateY(-50%)' }
  if (side === 'right') return { top: midY, left: rect.right + GAP, transform: 'translateY(-50%)' }
  return { top: rect.top - GAP, left: midX, transform: 'translateX(-50%) translateY(-100%)' }
}

export default function Tooltip({ content, position = 'top', delay = 300, focusable = false, className = '', children }) {
  const id = useId()
  const wrapperRef = useRef(null)
  const timer = useRef(null)
  const [shown, setShown] = useState(null)
  // The wrapped control carries the description, because that is what has focus.
  // Anything that is not a single element is described through the wrapper instead.
  const only = Children.count(children) === 1 && isValidElement(children) ? children : null
  const single = only !== null

  const show = useCallback(immediate => {
    clearTimeout(timer.current)
    const open = () => {
      // Aim at the control itself: the wrapper can be wider than it (a grid or flex cell).
      const wrapper = wrapperRef.current
      const rect = (single ? wrapper?.firstElementChild ?? wrapper : wrapper)?.getBoundingClientRect()
      if (rect) setShown({ rect, side: chooseSide(position, rect) })
    }
    if (immediate) open()
    else timer.current = setTimeout(open, delay)
  }, [delay, position, single])

  const hide = useCallback(() => {
    clearTimeout(timer.current)
    setShown(null)
  }, [])

  useEffect(() => () => clearTimeout(timer.current), [])

  useEffect(() => {
    if (!shown) return undefined
    const onKey = event => { if (event.key === 'Escape') hide() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [shown, hide])

  // Inside a dialog Escape reaches the dialog first (it owns the key), which asks the open
  // tooltip to go through this event instead of closing itself.
  const bubbleRef = useRef(null)
  useEffect(() => {
    const bubble = bubbleRef.current
    if (!shown || !bubble) return undefined
    bubble.addEventListener(DISMISS_TOOLTIP, hide)
    return () => bubble.removeEventListener(DISMISS_TOOLTIP, hide)
  }, [shown, hide])

  const describedBy = shown ? id : undefined
  const trigger = only
    ? cloneElement(only, { 'aria-describedby': [only.props['aria-describedby'], describedBy].filter(Boolean).join(' ') || undefined })
    : children

  const style = shown ? place(shown.rect, shown.side) : null
  const host = shown ? wrapperRef.current?.closest('dialog[open]') ?? document.body : null

  return (
    <span
      ref={wrapperRef}
      className={className || 'inline-flex'}
      tabIndex={focusable ? 0 : undefined}
      aria-describedby={only ? undefined : describedBy}
      onMouseEnter={() => show(false)}
      onMouseLeave={hide}
      onFocus={() => show(true)}
      onBlur={hide}
    >
      {trigger}
      {shown && host && createPortal(
        <div
          ref={bubbleRef}
          id={id}
          role="tooltip"
          className="pointer-events-none fixed z-tooltip w-max max-w-64 whitespace-normal break-words rounded-control border border-border bg-raised px-2.5 py-1.5 text-xs text-ink shadow-popover animate-tooltip-in"
          style={style}
        >
          {content}
        </div>,
        host,
      )}
    </span>
  )
}
