import { createElement, useId } from 'react'
import { cx } from './cx.js'

/**
 * Panels.
 *
 * Card: a panel, the surface on the ground (12px radius, no border). `padded` (default)
 * adds 24px of padding (16px on a phone); turn it off for a card whose rows or table run edge to edge. `as` picks
 * the element ('div' by default, 'li' or 'section' when that is what it is).
 *
 * CardHeader: the heading row inside a card. `title` is a real heading at `level`
 * (2 by default; pick the level the page's outline needs, never one for its size).
 * `meta` is a quiet note beside the title, `actions` sit at the far end.
 *
 * Section: Card + CardHeader + body in a labelled region (a landmark a screen
 * reader can jump to), for a block on a page that has a title of its own.
 */
export function Card({ as = 'div', padded = true, className, children, ...rest }) {
  return createElement(
    as,
    { ...rest, className: cx('min-w-0 rounded-panel bg-surface', padded && 'p-6 max-nav:p-4', className) },
    children,
  )
}

export function CardHeader({ title, level = 2, meta, actions, id, className }) {
  return (
    <header className={cx('mb-3 flex items-start justify-between gap-3', className)}>
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-0.5 self-center">
        {createElement(`h${level}`, { id, className: 'text-base font-medium text-ink' }, title)}
        {meta && <span className="text-sm text-muted">{meta}</span>}
      </div>
      {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
    </header>
  )
}

export function Section({ title, level = 2, meta, actions, padded = true, className, children }) {
  const headingId = useId()
  return (
    <Card as="section" aria-labelledby={headingId} padded={padded} className={className}>
      <CardHeader id={headingId} title={title} level={level} meta={meta} actions={actions} />
      {children}
    </Card>
  )
}
