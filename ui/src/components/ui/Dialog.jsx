import { useId, useLayoutEffect, useRef } from 'react'
import { X } from 'lucide-react'
import { useDialog } from '../../lib/useDialog.js'
import IconButton from './IconButton.jsx'
import { cx } from './cx.js'

/**
 * Dialog and Drawer: one modal base on the native <dialog> element.
 *
 *   <Dialog open={open} title="Add a person" onClose={close} footer={<Button>Save</Button>}>
 *     ...fields...
 *   </Dialog>
 *   <Drawer open={open} title="Annotate payment" onClose={close}>...</Drawer>
 *
 * The browser does the hard parts of a modal: showModal() puts it in the top layer
 * (above everything, so no z-index race with a toast or a menu), makes the page
 * behind inert, and draws the backdrop. On top of that this adds, through lib/useDialog:
 * focus moves in (to the element marked `data-autofocus`, else the dialog itself) and
 * returns to what opened it; Escape closes the topmost dialog wherever focus is; Tab
 * stays inside; no keystroke reaches the page behind (a screen's own shortcuts never
 * fire under a dialog). It also stops the page scrolling while one is open.
 *
 * Props (both)
 * - open: while false nothing is rendered, so a closed dialog is out of the page.
 * - title: the dialog's name and its h2. `hideTitle` keeps it for screen readers only.
 * - onClose: called for Escape, the Close button, the backdrop, and the browser closing it.
 *   Close it by setting `open` false.
 * - closable: show the Close button (default true). `dismissOnBackdrop` (default true):
 *   a click on the backdrop closes it.
 * - footer: a node pinned under the body, usually the buttons.
 * - onConfirm, danger: Enter confirms. With `danger`, Enter never confirms from the
 *   dialog itself: mark the safe button `data-autofocus`. (ConfirmDialog uses these.)
 * - className: added to the panel, e.g. a width.
 * Dialog: size 'sm' (24rem), 'md' (28rem, default) or 'lg' (40rem).
 * Drawer: side 'right' (default), 'left' or 'bottom'. At a side the panel is full height, 24rem
 * wide at most; at the bottom it is the window's width and as tall as what it holds.
 */
let locks = 0
let overflowBefore = ''
function lockScroll() {
  if (locks++ === 0) {
    overflowBefore = document.documentElement.style.overflow
    document.documentElement.style.overflow = 'hidden'
  }
  return () => {
    if (--locks === 0) document.documentElement.style.overflow = overflowBefore
  }
}

const SIZE = { sm: 'w-96', md: 'w-[28rem]', lg: 'w-[40rem]' }

const PANEL =
  // focus:outline-none: a dialog with no field takes focus itself, and a ring round the whole
  // panel says nothing about where the keyboard is (its controls draw their own).
  'flex-col bg-surface p-0 text-ink shadow-dialog open:flex backdrop:bg-black/60 animate-fade focus:outline-none'

const SHAPE = {
  dialog: 'm-auto max-h-[calc(100dvh-3rem)] max-w-[calc(100vw-2rem)] overflow-hidden rounded-panel border border-border',
  drawer: 'fixed inset-y-0 m-0 h-dvh max-h-none w-96 max-w-full overflow-hidden rounded-none border-border',
  bottom: 'fixed inset-x-0 bottom-0 top-auto m-0 max-h-[85dvh] w-full max-w-full overflow-hidden rounded-t-panel border-t border-border pb-[env(safe-area-inset-bottom)]',
}
const DRAWER_SIDE = {
  left: 'mr-auto border-r animate-drawer-left',
  right: 'ml-auto border-l animate-drawer-right',
}

function Sheet({
  kind, title, hideTitle = false, onClose, onConfirm, danger, closable = true, dismissOnBackdrop = true,
  size = 'md', side = 'right', footer, className, children,
}) {
  const titleId = useId()
  const dialog = useDialog({ onCancel: onClose, onConfirm, danger })
  const latestClose = useRef(onClose)
  latestClose.current = onClose
  const pressedOnBackdrop = useRef(false)

  // Layout effect, so the dialog is open before the hook's own effect moves focus into it.
  useLayoutEffect(() => {
    const el = dialog.ref.current
    if (!el.open) el.showModal()
    const unlock = lockScroll()
    // Escape normally arrives as a key and is handled by the hook. This is the browser's
    // own request to close (for example a second Escape): React closes it, not the browser.
    const onCancel = event => {
      event.preventDefault()
      latestClose.current?.()
    }
    // The dialog closed by itself, so React has to hear about it.
    const onNativeClose = () => latestClose.current?.()
    el.addEventListener('cancel', onCancel)
    el.addEventListener('close', onNativeClose)
    return () => {
      el.removeEventListener('cancel', onCancel)
      el.removeEventListener('close', onNativeClose)
      unlock()
      if (el.open) el.close()
    }
  }, [dialog.ref])

  const drawer = kind === 'drawer'
  return (
    <dialog
      ref={dialog.ref}
      tabIndex={dialog.tabIndex}
      onKeyDown={dialog.onKeyDown}
      aria-modal="true"
      aria-labelledby={titleId}
      data-side={drawer ? side : undefined}
      onMouseDown={event => { pressedOnBackdrop.current = event.target === event.currentTarget }}
      onClick={event => {
        const onBackdrop = event.target === event.currentTarget && pressedOnBackdrop.current
        pressedOnBackdrop.current = false
        // The second click of a double click may miss a panel that the first one shrank.
        if (onBackdrop && dismissOnBackdrop && event.detail < 2) onClose?.()
      }}
      className={cx(
        PANEL,
        !drawer && [SHAPE.dialog, SIZE[size]],
        drawer && (side === 'bottom' ? [SHAPE.bottom, 'animate-drawer-bottom'] : [SHAPE.drawer, DRAWER_SIDE[side]]),
        className,
      )}
    >
      <header className={cx('flex items-start justify-between gap-4 px-5 pt-5', hideTitle ? 'pb-0' : 'pb-3')}>
        <h2 id={titleId} className={hideTitle ? 'sr-only' : 'text-base font-medium text-ink'}>{title}</h2>
        {closable && <IconButton icon={X} label="Close" size="sm" onClick={onClose} className="-mr-1.5 -mt-0.5" />}
      </header>
      {children ? <div className="min-h-0 flex-1 overflow-y-auto px-5 pb-5">{children}</div> : null}
      {footer && <footer className="flex flex-wrap items-center justify-end gap-2 border-t border-border px-5 py-3">{footer}</footer>}
    </dialog>
  )
}

export function Dialog({ open, ...props }) {
  return open ? <Sheet kind="dialog" {...props} /> : null
}

export function Drawer({ open, ...props }) {
  return open ? <Sheet kind="drawer" {...props} /> : null
}
