import { cx } from './cx.js'

/**
 * A small label for a state or a category: "Balanced", "Food", "Stopped".
 * tone: 'neutral' (default), 'hue' (the current month or a selected thing),
 * 'positive', 'warning', 'negative'. The text always says what it means: tone
 * never carries the meaning alone. `icon` is a lucide component drawn as decoration.
 */
const TONE = {
  neutral: 'text-muted',
  hue: 'text-hue',
  positive: 'text-positive',
  warning: 'text-warning',
  negative: 'text-negative',
}

export default function Pill({ tone = 'neutral', icon: Icon, className, children, ...rest }) {
  return (
    <span
      {...rest}
      className={cx(
        'inline-flex h-5.5 items-center gap-1 whitespace-nowrap rounded-full border border-border bg-raised px-2 text-xs font-medium',
        TONE[tone],
        className,
      )}
    >
      {Icon && <Icon size={12} aria-hidden="true" />}
      {children}
    </span>
  )
}
