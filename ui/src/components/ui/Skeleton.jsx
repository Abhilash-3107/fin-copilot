import { cx } from './cx.js'

/**
 * A loading placeholder: a flat bar at the size of what is coming, no shimmer.
 *
 *   <Skeleton className="h-8 w-32" />         one bar, sized by you
 *   <Skeleton lines={4} label="Loading payments" />   four rows, announced once
 *
 * Bars are hidden from a screen reader. Give `label` and the group is a polite
 * status that says it once instead.
 */
export default function Skeleton({ lines = 1, label, className }) {
  const bar = (i, size) => (
    <div key={i} data-testid="skeleton-bar" aria-hidden="true" className={cx('rounded-control bg-raised', size)} />
  )
  if (lines === 1 && !label) return bar(0, className ?? 'h-4 w-full')
  return (
    <div role={label ? 'status' : undefined} aria-hidden={label ? undefined : 'true'} className={cx('grid gap-3', className)}>
      {label && <span className="sr-only">{label}</span>}
      {Array.from({ length: lines }, (_, i) => bar(i, 'h-4 w-full'))}
    </div>
  )
}
