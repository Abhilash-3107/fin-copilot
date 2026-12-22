import { forwardRef } from 'react'
import { Loader2 } from 'lucide-react'
import { cx } from './cx.js'

/**
 * A button that is only an icon. It has to say what it does, so `label` is required
 * and becomes its accessible name (never rely on a Tooltip for that).
 *
 * Props
 * - icon: a lucide icon component.
 * - label: the accessible name, e.g. "Delete Priya".
 * - size: 'md' (44px square, default) or 'sm' (32px).
 * - variant: 'ghost' (default), 'danger' (turns red on hover, for delete) or
 *   'inverse' (for a control that sits on an ink-coloured surface, such as a toast).
 * - loading: as on Button; the icon becomes a spinner and clicks are ignored.
 *
 * On a touch screen the hit area grows to 44px through an invisible pseudo-element,
 * so the icon and its square do not change size and neighbours do not move. At `sm`
 * (32px) that area reaches 6px past each edge, so keep neighbouring controls at least 8px
 * apart or their touch areas overlap.
 */
const SIZE = { md: 'size-11', sm: 'size-8' }
const VARIANT = {
  ghost: 'text-muted hover:bg-raised hover:text-ink',
  danger: 'text-muted hover:bg-raised hover:text-negative',
  inverse: 'text-ground hover:bg-ground/15 focus-visible:outline-ground',
}

const IconButton = forwardRef(function IconButton(
  { icon: Icon, label, size = 'md', variant = 'ghost', loading = false, className, onClick, type = 'button', ...rest },
  ref,
) {
  if (!label) console.error('IconButton needs a label: an icon alone gives a screen reader no name.')
  const busy = loading ? { 'aria-busy': 'true', 'aria-disabled': 'true' } : null
  return (
    <button
      ref={ref}
      type={type}
      aria-label={label}
      onClick={event => {
        if (loading) event.preventDefault()
        else onClick?.(event)
      }}
      {...busy}
      {...rest}
      className={cx(
        'relative inline-flex shrink-0 items-center justify-center rounded-control transition-colors duration-base',
        'disabled:cursor-not-allowed disabled:text-faint disabled:hover:bg-transparent',
        'pointer-coarse:after:absolute pointer-coarse:after:left-1/2 pointer-coarse:after:top-1/2',
        'pointer-coarse:after:size-11 pointer-coarse:after:-translate-x-1/2 pointer-coarse:after:-translate-y-1/2',
        SIZE[size],
        VARIANT[variant],
        className,
      )}
    >
      {loading ? <Loader2 size={16} className="animate-spin" aria-hidden="true" /> : Icon && <Icon size={16} aria-hidden="true" />}
    </button>
  )
})

export default IconButton
