import { cx } from './ui/cx.js'

// The one thing a page asks for next, or has just done: two lines and one action.
// `quiet` is for what can wait while something else asks. `stack` lets the actions go under
// the words where the two do not fit side by side.
export default function Note({ title, sub, action, quiet = false, role, subWideOnly = false, stack = false, focusRef }) {
  return (
    <div role={role} ref={focusRef} tabIndex={focusRef ? -1 : undefined} className={cx(focusRef && 'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent', 'flex items-center justify-between gap-4 rounded-panel', stack && 'flex-wrap gap-y-2', ' px-5 py-4 max-nav:px-4 max-nav:py-3', quiet ? 'bg-surface' : 'bg-tint')}>
      <div className={cx('min-w-0', stack && 'flex-1 basis-64')}>
        <p className="text-base font-medium text-ink">{title}</p>
        {sub && <p className={cx('text-sm text-muted', subWideOnly && 'max-nav:hidden')}>{sub}</p>}
      </div>
      {action}
    </div>
  )
}
