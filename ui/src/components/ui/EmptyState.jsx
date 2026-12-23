import { cx } from './cx.js'

/**
 * What a list or screen shows when there is nothing in it: what is missing, and
 * what to do about it. `title` is required; `description` explains; `action` is a
 * node (a Button) for the one next step; `icon` is a lucide component drawn above.
 * It is for an empty result. A failed load is an InlineError, never an EmptyState.
 */
export default function EmptyState({ title, description, action, icon: Icon, className }) {
  return (
    <div className={cx('flex flex-col items-center justify-center rounded-control border border-dashed border-control px-4 py-10 text-center', className)}>
      {Icon && <Icon size={20} aria-hidden="true" className="mb-3 text-muted" />}
      <p className="text-base font-medium text-ink">{title}</p>
      {description && <p className="mt-1 max-w-sm text-sm text-muted">{description}</p>}
      {action && <div className="mt-4">{action}</div>}
    </div>
  )
}
