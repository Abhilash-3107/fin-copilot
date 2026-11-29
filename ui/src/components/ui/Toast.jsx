import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { AlertCircle, CheckCircle2, X } from 'lucide-react'
import IconButton from './IconButton.jsx'
import { cx } from './cx.js'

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
 * it. It is a dark pill on a light page and a light one on a dark page (the primary
 * colours), so it reads above anything.
 */
const ICON = { success: CheckCircle2, error: AlertCircle }

function Toast({ toast, onDismiss, onAction }) {
  const { id, message, type, duration, action } = toast
  const [hover, setHover] = useState(false)
  const [focus, setFocus] = useState(false)
  const dismiss = useRef(onDismiss)
  dismiss.current = onDismiss
  const paused = hover || focus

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
      onFocus={() => setFocus(true)}
      onBlur={() => setFocus(false)}
      className="pointer-events-auto flex max-w-[min(32rem,calc(100vw-2rem))] items-center gap-3 rounded-panel bg-primary py-2 pl-4 pr-2 text-sm text-on-primary shadow-toast animate-fade"
    >
      {Icon && <Icon size={16} aria-hidden="true" className="shrink-0" />}
      <span className="min-w-0 break-words">{message}</span>
      {action && (
        <button
          type="button"
          onClick={() => onAction(toast)}
          className="shrink-0 rounded-control px-1 font-medium underline underline-offset-4 focus-visible:outline-on-primary"
        >
          {action.label}
        </button>
      )}
      <IconButton icon={X} label="Dismiss notification" size="sm" variant="inverse" onClick={() => onDismiss(id)} />
    </div>
  )
}

export function ToastStack({ toasts, onDismiss, onAction }) {
  const ref = useRef(null)

  // A modal dialog sits in the top layer, above every ordinary element, so the stack joins
  // the top layer too (a manual popover) and is lifted above a dialog opened before it.
  // Browsers without popovers keep the plain fixed stack.
  useLayoutEffect(() => {
    const el = ref.current
    if (!el || typeof el.showPopover !== 'function') return
    try {
      if (el.matches(':popover-open') && toasts.length && document.querySelector('dialog:modal')) el.hidePopover()
      if (!el.matches(':popover-open')) el.showPopover()
    } catch {
      // Not in a document that can show popovers: the stack stays an ordinary fixed element.
    }
  }, [toasts])

  const render = list => list.map(t => <Toast key={t.id} toast={t} onDismiss={onDismiss} onAction={onAction} />)
  return (
    <div
      ref={ref}
      popover="manual"
      className={cx(
        'pointer-events-none fixed inset-x-0 bottom-6 top-auto z-toast m-0 flex h-auto w-full flex-col items-center gap-2',
        'overflow-visible border-0 bg-transparent p-0 px-4 text-ink',
      )}
    >
      <div role="status" aria-atomic="false" className="flex flex-col items-center gap-2">
        {render(toasts.filter(t => t.type !== 'error'))}
      </div>
      <div role="alert" aria-atomic="false" className="flex flex-col items-center gap-2">
        {render(toasts.filter(t => t.type === 'error'))}
      </div>
    </div>
  )
}
