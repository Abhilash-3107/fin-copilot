import { useEffect, useRef, useState } from 'react'
import { cx } from '../ui/cx.js'
import { readStored, writeStored } from '../../lib/storage.js'

const KEY = 'fc-chat-panel-width'
export const DEFAULT = 380
const MIN = 320
const STEP = 16
// The menu (200px) and the narrowest the pages are drawn well at (660px).
const BESIDE = 860

// Beside the page it leaves the page whole; over the page (below 1240px, as in ChatPanel) it
// takes up to six tenths of the window.
const widest = () => Math.max(DEFAULT, Math.round(window.innerWidth <= 1240 ? window.innerWidth * 0.6 : window.innerWidth - BESIDE))
const within = (width, max) => Math.min(max, Math.max(MIN, Math.round(width)))

/** The panel's width: what the person chose, as far as this window has room for it. */
export function usePanelWidth() {
  const [chosen, setChosen] = useState(() => Number(readStored(KEY)) || DEFAULT)
  const [max, setMax] = useState(widest)
  useEffect(() => {
    const fit = () => setMax(widest())
    window.addEventListener('resize', fit)
    return () => window.removeEventListener('resize', fit)
  }, [])
  return { width: within(chosen, max), max, setWidth: width => setChosen(within(width, max)) }
}

/** The panel's left edge: dragged, moved with the arrow keys, or double-clicked to start over. */
export default function PanelEdge({ width, max, setWidth }) {
  const drag = useRef(null)
  const [dragging, setDragging] = useState(false)

  function keep(next) {
    setWidth(next)
    writeStored(KEY, next === DEFAULT ? null : String(within(next, max)))
  }

  function start(event) {
    if (event.button !== 0) return
    // No text is selected on the way.
    event.preventDefault()
    event.currentTarget.setPointerCapture(event.pointerId)
    drag.current = { x: event.clientX, width, to: width }
    setDragging(true)
  }
  function move(event) {
    if (!drag.current) return
    drag.current.to = drag.current.width + drag.current.x - event.clientX
    setWidth(drag.current.to)
  }
  function end() {
    if (!drag.current) return
    const { to, width: from } = drag.current
    drag.current = null
    setDragging(false)
    if (to !== from) keep(to)
  }

  function onKeyDown(event) {
    const next = { ArrowLeft: width + STEP, ArrowRight: width - STEP, Home: MIN, End: max, Enter: DEFAULT }[event.key]
    if (next === undefined || event.altKey || event.ctrlKey || event.metaKey) return
    event.preventDefault()
    keep(next)
  }

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label="Width of Ask Solon"
      aria-valuemin={MIN}
      aria-valuemax={max}
      aria-valuenow={width}
      tabIndex={0}
      title="Drag to resize, double-click to reset"
      onPointerDown={start}
      onPointerMove={move}
      onPointerUp={end}
      onPointerCancel={end}
      onLostPointerCapture={end}
      onDoubleClick={() => keep(DEFAULT)}
      onKeyDown={onKeyDown}
      className="group absolute inset-y-0 -left-1.5 z-10 w-3 cursor-col-resize touch-none outline-none"
    >
      <span
        aria-hidden="true"
        className={cx(
          'absolute inset-y-0 left-1/2 w-0.5 -translate-x-1/2 group-hover:bg-control group-focus-visible:bg-accent',
          dragging && 'bg-accent!',
        )}
      />
    </div>
  )
}
