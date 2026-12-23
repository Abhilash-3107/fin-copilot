import { useState } from 'react'
import { ChevronRight } from 'lucide-react'
import { cx } from '../ui/cx.js'

// A part that is there when asked for, with a mark that says it opens. `children` may be a
// function of whether it is open, for what should not be drawn before.
export default function Disclosure({ title, initiallyOpen = false, className, children, ...rest }) {
  const [open, setOpen] = useState(initiallyOpen)
  return (
    <details {...rest} open={open} className={cx('border-t border-rule', className)} onToggle={e => setOpen(e.currentTarget.open)}>
      <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-3 text-ink [&::-webkit-details-marker]:hidden">
        {title}
        <ChevronRight aria-hidden="true" size={16} className={cx('shrink-0 text-muted', open && 'rotate-90')} />
      </summary>
      <div className="pb-4">{typeof children === 'function' ? children(open) : children}</div>
    </details>
  )
}
