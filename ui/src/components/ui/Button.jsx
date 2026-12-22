import { forwardRef } from 'react'
import { Loader2 } from 'lucide-react'
import { cx } from './cx.js'

/**
 * The one button.
 *
 * Props
 * - variant: 'primary' (filled with the accent: one per screen), 'secondary'
 *   (default, a quiet fill), 'ghost' (text until hovered), 'danger' (destructive
 *   confirm). A disabled button of any kind is an outline, whether it says `disabled` or
 *   `aria-disabled` (which keeps it in the Tab order).
 * - size: 'md' (44px, default) or 'sm' (32px, for rows; 44px on a touch screen).
 * - icon: a lucide icon component drawn before the label, as decoration.
 * - loading: the work is running. The button keeps its label and its focus, says
 *   aria-busy, and ignores clicks and submits (it is not `disabled`, so a keyboard
 *   user is not thrown out of it).
 * - as: render as another element or component, such as 'a' or a router Link.
 * - everything else (onClick, type, disabled, aria-*, data-*, ref) goes to the element.
 *   `type` defaults to 'button', so a button never submits a form by accident.
 */
export const VARIANT = {
  primary: 'border-transparent bg-accent font-semibold text-on-accent hover:opacity-90',
  secondary: 'border-transparent bg-raised font-medium text-ink hover:bg-hover',
  ghost: 'border-transparent bg-transparent font-medium text-muted hover:bg-hover hover:text-ink',
  danger: 'border-transparent bg-negative font-semibold text-on-accent hover:opacity-90',
}

const SIZE = {
  md: 'h-11 px-4 text-base',
  sm: 'h-8 px-3 text-sm pointer-coarse:min-h-11',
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
        'inline-flex shrink-0 select-none items-center justify-center gap-2 whitespace-nowrap rounded-control border',
        'transition-colors duration-base motion-safe:active:translate-y-px',
        'disabled:cursor-not-allowed disabled:border-border-strong disabled:bg-transparent disabled:text-muted disabled:hover:bg-transparent',
        // aria-disabled looks the same. A busy button is aria-disabled too, and keeps its own look.
        'aria-disabled:not-aria-busy:cursor-not-allowed aria-disabled:not-aria-busy:border-border-strong aria-disabled:not-aria-busy:bg-transparent',
        'aria-disabled:not-aria-busy:text-muted aria-disabled:not-aria-busy:translate-y-0',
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
