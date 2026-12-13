import { useId } from 'react'
import { Card, CardHeader } from './ui'
import { cx } from './ui/cx.js'

// A titled panel whose rows run edge to edge (a list, a table, a ranked set of links).
// It is the kit's Section for content that needs the full width: the title keeps the
// card's 20px of padding and the body is yours, so a row's hover and its hairline reach
// the edges. A labelled region with a real heading, like Section. For a panel with
// padded content (a chart, a form), use Section.
//
// title, meta, actions, level: as CardHeader. className: layout, e.g. "h-full".
export default function Block({ title, meta, actions, level = 2, className, children }) {
  const headingId = useId()
  return (
    <Card as="section" aria-labelledby={headingId} padded={false} className={cx('overflow-hidden', className)}>
      <div className="px-5 pt-4">
        <CardHeader id={headingId} title={title} level={level} meta={meta} actions={actions} />
      </div>
      {children}
    </Card>
  )
}
