import { Link, useLocation } from 'react-router-dom'
import ShellActions from './ShellActions.jsx'
import { places, currentIn } from '../lib/navigation.js'
import { useChat } from '../contexts/ChatContext.jsx'
import RecentChats from './chat/RecentChats.jsx'

const ROW = 'flex min-h-11 shrink-0 items-center rounded-control px-3 text-left transition-colors duration-base '
  // Hover only turns the words to ink: the fill belongs to the selected item.
  + 'text-muted hover:text-ink aria-[current]:bg-active aria-[current]:text-ink'

// The menu of a wide window: the name, the screens as text, and the app-wide actions at
// its foot. A narrow window has BottomBar in its place (Layout chooses).
export default function Sidebar() {
  const { pathname } = useLocation()
  const { offered } = useChat()
  return (
    <aside className="flex w-50 shrink-0 flex-col gap-4 overflow-y-auto px-4 py-7">
      <Link to="/month" className="rounded-control px-3 font-semibold text-ink">
        Finance Copilot
      </Link>
      <nav aria-label="Main" className="flex flex-col gap-0.5">
        {places(offered).menu.map(item => (
          <Link key={item.to} to={item.to} aria-current={currentIn(item, pathname)} className={ROW}>
            {item.label}
          </Link>
        ))}
      </nav>
      {offered && /^\/ask(\/|$)/.test(pathname) && <RecentChats className="flex flex-col gap-0.5 border-t border-rule pt-3" />}
      <div className="mt-auto flex flex-col gap-0.5 text-sm">
        <ShellActions className={ROW} />
      </div>
    </aside>
  )
}
