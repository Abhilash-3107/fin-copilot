import { cx } from './ui/cx.js'

// The one thing a page asks for next, or has just done: two lines and one action.
// `quiet` is for what can wait while something else asks.
export default function Note({ title, sub, action, quiet = false, role, subWideOnly = false }) {
  return (
    <div role={role} className={cx('flex items-center justify-between gap-4 rounded-panel px-5 py-4 max-nav:px-4 max-nav:py-3', quiet ? 'bg-surface' : 'bg-tint')}>
      <div className="min-w-0">
        <p className="text-base font-medium text-ink">{title}</p>
        {sub && <p className={cx('text-sm text-muted', subWideOnly && 'max-nav:hidden')}>{sub}</p>}
      </div>
      {action}
    </div>
  )
}
