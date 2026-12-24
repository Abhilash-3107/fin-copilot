import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTopDialog } from '../../lib/useDialog.js'
import { AlertCircle, CheckCircle2, X } from 'lucide-react'
import IconButton from './IconButton.jsx'

/**
 * ToastStack draws the toasts. State lives in ToastContext (useToast); this is the
 * part that is on the screen.
 *
 * toasts: [{ id, message, type: 'info' | 'success' | 'error', duration, action?: { label, onClick } }]
 * onDismiss(id): called by the Dismiss button and when `duration` runs out.
 * onAction(toast): called by the action button.
 *
 * Two live regions, always mounted: role="status" holds every toast but errors, and
 * role="alert" holds errors. They are never added or removed with a toast, because a
 * screen reader announces text put into a region that is already there, not a region
 * that appears with its text. A toast waits while the pointer is on it or focus is in
 * it. Its action gives the keyboard back to where it was before it came to the toast. While a modal dialog is open the stack is drawn inside the topmost one, because the
 * browser makes everything outside a modal inert: an Undo raised under a dialog is still
 * reachable by mouse and by Tab, and a click on it is not a click on the backdrop. It is a dark pill on a light page and a light one on a dark page (ink and
 * ground swapped), so it reads above anything.
 */
const ICON = { success: CheckCircle2, error: AlertCircle }

function Toast({ toast, onDismiss, onAction }) {
  const { id, message, type, duration, action } = toast
  const [hover, setHover] = useState(false)
  const [focus, setFocus] = useState(false)
  const dismiss = useRef(onDismiss)
  dismiss.current = onDismiss
  const paused = hover || focus
  const messageId = useId()
  // Where the keyboard was before it came here: the toast goes with its action, and focus
  // must not go with it to the top of the page.
  const cameFrom = useRef(null)

  function focused(event) {
    setFocus(true)
    if (!event.currentTarget.contains(event.relatedTarget)) cameFrom.current = event.relatedTarget
  }

  function act(event) {
    const held = event.currentTarget.closest('[data-toast]').contains(document.activeElement)
    onAction(toast)
    if (!held) return
    const back = cameFrom.current?.isConnected ? cameFrom.current : document.querySelector('h1')
    if (back?.tagName === 'H1') back.setAttribute('tabindex', '-1')
    back?.focus({ preventScroll: true })
  }

  useEffect(() => {
    if (paused || !duration) return undefined
    const timer = setTimeout(() => dismiss.current(id), duration)
    return () => clearTimeout(timer)
  }, [paused, duration, id])

  const Icon = ICON[type]
  return (
    <div
      data-toast
      data-tone={type}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onFocus={focused}
      onBlur={() => setFocus(false)}
      className="pointer-events-auto flex max-w-[min(32rem,calc(100vw-2rem))] items-center gap-3 rounded-panel bg-ink py-2 pl-4 pr-2 text-sm text-ground shadow-toast animate-fade"
    >
      {Icon && <Icon size={16} aria-hidden="true" className="shrink-0" />}
      <span id={messageId} className="min-w-0 break-words">{message}</span>
      {action && (
        <button
          type="button"
          onClick={act}
          aria-describedby={messageId}
          className="shrink-0 rounded-control px-1 font-medium underline underline-offset-4 focus-visible:outline-ground"
        >
          {action.label}
        </button>
      )}
      <IconButton icon={X} label="Dismiss notification" size="sm" variant="inverse" onClick={() => onDismiss(id)} />
    </div>
  )
}

// The element the stack is drawn in. It is made here and moved by hand, not by React: it
// lives in <body> until a modal dialog opens, then moves into that dialog (so the toasts
// stay clickable and in the tab order, which a modal otherwise makes inert), and back when
// the dialog closes. Moving one node keeps its live regions and toasts as they are.
function useStackHost() {
  const [host] = useState(() => {
    const el = document.createElement('div')
    el.dataset.toastStack = ''
    el.className = 'print:hidden pointer-events-none fixed inset-x-0 bottom-[calc(1.5rem+var(--approval-space,0px))] xl:bottom-6 max-nav:bottom-[calc(5rem+var(--approval-space,0px))] max-nav:[body:has([data-progress-line])_&]:bottom-[calc(8rem+var(--approval-space,0px))] z-toast flex flex-col items-center gap-2 px-4 text-ink'
    return el
  })
  const dialog = useTopDialog()
  useLayoutEffect(() => {
    const parent = dialog ?? document.body
    if (host.parentNode !== parent) parent.appendChild(host)
  }, [host, dialog])
  useLayoutEffect(() => () => host.remove(), [host])
  return host
}

export function ToastStack({ toasts, onDismiss, onAction }) {
  const host = useStackHost()
  const render = list => list.map(t => <Toast key={t.id} toast={t} onDismiss={onDismiss} onAction={onAction} />)
  return createPortal(
    <>
      <div role="status" aria-atomic="false" className="flex flex-col items-center gap-2">
        {render(toasts.filter(t => t.type !== 'error'))}
      </div>
      <div role="alert" aria-atomic="false" className="flex flex-col items-center gap-2">
        {render(toasts.filter(t => t.type === 'error'))}
      </div>
    </>,
    host,
  )
}
