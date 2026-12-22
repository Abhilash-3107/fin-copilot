import { Link, useLocation } from 'react-router-dom'
import { BAR, currentIn } from '../lib/navigation.js'

// The menu of a narrow window: four places along the bottom, where a thumb reaches.
export default function BottomBar() {
  const { pathname } = useLocation()
  return (
    <nav aria-label="Main" className="flex shrink-0 justify-between gap-1 border-t border-rule bg-ground px-3 pt-2 pb-[max(0.5rem,env(safe-area-inset-bottom))]">
      {BAR.map(item => (
        <Link
          key={item.to}
          to={item.to}
          aria-current={currentIn(item, pathname)}
          className="flex min-h-11 items-center whitespace-nowrap rounded-control px-3 text-sm text-muted aria-[current]:bg-active aria-[current]:text-ink"
        >
          {item.label}
        </Link>
      ))}
    </nav>
  )
}
