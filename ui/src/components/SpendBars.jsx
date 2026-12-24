import { Link } from 'react-router-dom'
import { Ellipsis } from 'lucide-react'
import Amount from './Amount.jsx'
import CategoryIcon from './CategoryIcon.jsx'
import { cx } from './ui/cx.js'

// One line per row of spending (lib/spend.js): what, how much, and a bar on the scale of
// the largest, with the part that is a best guess faded. The faded part is under 3:1, so
// the figure is always beside it and the page says what it adds up to in words. With
// `icons`, a row with `to` is a way into the rows behind it; without, it is a small picture.
const LINE = 'flex min-h-13 items-center gap-4 py-1.5 text-ink max-nav:min-h-11 max-nav:py-1'

export default function SpendBars({ rows, icons = false }) {
  const max = Math.max(1, ...rows.map(r => (r.plain ? 0 : r.total)))
  return (
    <ul>
      {rows.map(row => {
        // Money that came back is said in words and a figure, never drawn like spending.
        if (row.plain) {
          return (
            <li key={row.key} data-row="refunds" className={cx('flex items-baseline justify-between gap-3 py-2 text-sm text-muted', icons && 'border-t border-rule')}>
              <span>{row.label}</span>
              <Amount value={row.total} decimals={0} />
            </li>
          )
        }
        const width = Math.max(0, (row.total / max) * 100)
        const sure = row.total > 0 ? 100 - Math.min(100, (row.guess / row.total) * 100) : 100
        const body = (
          <>
            {icons && (row.rest
              ? <Ellipsis aria-hidden="true" size={18} className="shrink-0" />
              : <CategoryIcon category={row.category} size={18} />)}
            <span className="min-w-0 flex-1">
              <span className="flex items-baseline justify-between gap-3">
                <span className="truncate">{row.label}</span>
                <Amount value={row.total} decimals={0} />
              </span>
              <span aria-hidden="true" className="mt-1 block h-[5px]">
                <span
                  data-bar
                  className="block h-full min-w-[3px] rounded-full"
                  style={{
                    width: `${width}%`,
                    background: `linear-gradient(90deg, var(--accent) ${sure}%, var(--accent-faded) 0)`,
                  }}
                />
              </span>
            </span>
          </>
        )
        return (
          <li key={row.key} data-row={row.rest ? 'rest' : 'category'} className={icons ? 'border-t border-rule' : undefined}>
            {icons && row.to ? (
              <Link to={row.to} className={cx(LINE, 'transition-colors duration-base hover:bg-hover')}>
                {body}
              </Link>
            ) : (
              <div className={icons ? LINE : 'flex py-1.5'}>{body}</div>
            )}
          </li>
        )
      })}
    </ul>
  )
}
