import { forwardRef } from 'react'
import { Loader2 } from 'lucide-react'
import { cx } from './cx.js'

/**
 * The one button.
 *
 * Props
 * - variant: 'primary' (the inverse of the ground: one per screen), 'secondary'
 *   (default), 'ghost' (text until hovered), 'danger' (destructive confirm).
 * - size: 'md' (36px, default) or 'sm' (28px). Both grow to 44px on a touch screen.
 * - icon: a lucide icon component drawn before the label, as decoration.
 * - loading: the work is running. The button keeps its label and its focus, says
 *   aria-busy, and ignores clicks and submits (it is not `disabled`, so a keyboard
 *   user is not thrown out of it).
 * - as: render as another element or component, such as 'a' or a router Link.
 * - everything else (onClick, type, disabled, aria-*, data-*, ref) goes to the element.
 *   `type` defaults to 'button', so a button never submits a form by accident.
 */
export const VARIANT = {
  primary: 'border-transparent bg-primary text-on-primary hover:opacity-90',
  secondary: 'border-control bg-surface text-ink hover:bg-raised',
  ghost: 'border-transparent bg-transparent text-muted hover:bg-raised hover:text-ink',
  danger: 'border-transparent bg-negative text-on-primary hover:opacity-90',
}

const SIZE = {
  md: 'h-9 px-3 text-sm pointer-coarse:min-h-11',
  sm: 'h-7 px-2.5 text-xs pointer-coarse:min-h-11',
}

const Button = forwardRef(function Button(
  { variant = 'secondary', size = 'md', icon: Icon, loading = false, as: Tag = 'button', className, children, onClick, type, ...rest },
  ref,
) {
  const isNativeButton = Tag === 'button'
  const busy = loading ? { 'aria-busy': 'true', 'aria-disabled': 'true' } : null

  function handleClick(event) {
    if (loading) {
      event.preventDefault()
      return
    }
    onClick?.(event)
  }

  return (
    <Tag
      ref={ref}
      type={isNativeButton ? (type ?? 'button') : type}
      onClick={handleClick}
      {...busy}
      {...rest}
      className={cx(
        'inline-flex shrink-0 select-none items-center justify-center gap-2 whitespace-nowrap rounded-control border font-medium',
        'transition-colors duration-base motion-safe:active:translate-y-px',
        'disabled:cursor-not-allowed disabled:border-border-strong disabled:bg-active disabled:text-muted',
        loading && 'cursor-progress',
        VARIANT[variant],
        SIZE[size],
        className,
      )}
    >
      {loading ? <Loader2 size={16} className="animate-spin" aria-hidden="true" /> : Icon && <Icon size={16} aria-hidden="true" />}
      {children}
    </Tag>
  )
})

export default Button
