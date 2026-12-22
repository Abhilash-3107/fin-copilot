import { useEffect, useRef } from 'react'
import { Link, NavLink, useLocation } from 'react-router-dom'
import {
  LayoutDashboard, List, ClipboardCheck, Layers,
  Users, Upload, BarChart2, Settings,
} from 'lucide-react'
import { Drawer, Mark } from './ui'
import { cx } from './ui/cx.js'

const NAV = [
  { to: '/dashboard',    icon: LayoutDashboard, label: 'Dashboard' },
  { to: '/transactions', icon: List,             label: 'Transactions' },
  { to: '/review',       icon: ClipboardCheck,  label: 'Teach Me' },
  { to: '/groups',       icon: Layers,           label: 'Groups' },
  { to: '/people',       icon: Users,            label: 'People' },
  { to: '/upload',       icon: Upload,           label: 'Add Statement' },
  { to: '/insights',     icon: BarChart2,        label: 'Money Map' },
]

// The same width as Tailwind's `lg` breakpoint, used below: from here up the menu is a
// rail. A tablet at 768 gets the page the full width and the menu in a drawer.
const RAIL_QUERY = '(min-width: 1024px)'

const linkClass = ({ isActive }) => cx(
  'flex h-9 items-center gap-3 rounded-control px-2.5 text-sm transition-colors duration-base pointer-coarse:h-11',
  isActive ? 'bg-active font-medium text-ink' : 'text-muted hover:bg-raised hover:text-ink',
)

function Brand({ className }) {
  return (
    <Link to="/dashboard" className={cx('flex items-center gap-2.5 rounded-control font-medium text-ink', className)}>
      <Mark className="size-5.5" />
      Finance Copilot
    </Link>
  )
}

function Menu() {
  return (
    <nav aria-label="Main" className="flex h-full min-h-0 flex-1 flex-col gap-0.5">
      {NAV.map(({ to, icon: Icon, label }) => (
        <NavLink key={to} to={to} className={linkClass}>
          <Icon size={16} strokeWidth={1.75} aria-hidden="true" />
          {label}
        </NavLink>
      ))}
      <NavLink to="/settings" className={state => cx(linkClass(state), 'mt-auto')}>
        <Settings size={16} strokeWidth={1.75} aria-hidden="true" />
        Settings
      </NavLink>
    </nav>
  )
}

// A rail at lg and up. Below lg the menu is a left Drawer (the kit's, so it is a real
// modal: focus goes in, Escape closes, the page behind is inert, and nothing of it is
// in the page while it is shut), opened from the top bar and driven by `open` and
// `onClose` from Layout. A route change closes it, so a tap navigates and dismisses
// in one gesture, and so does growing the window to rail width.
export default function Sidebar({ open, onClose }) {
  const { pathname } = useLocation()
  // Only a change of route closes it, not the first render.
  const shownPath = useRef(pathname)
  useEffect(() => {
    if (shownPath.current === pathname) return
    shownPath.current = pathname
    onClose?.()
  }, [pathname, onClose])

  useEffect(() => {
    if (!open || typeof window.matchMedia !== 'function') return undefined
    const query = window.matchMedia(RAIL_QUERY)
    const grown = event => { if (event.matches) onClose?.() }
    query.addEventListener('change', grown)
    return () => query.removeEventListener('change', grown)
  }, [open, onClose])

  return (
    <>
      <aside className="hidden w-56 shrink-0 flex-col gap-4 border-r border-border bg-ground px-3 py-4 lg:flex">
        <Brand className="px-2.5 py-1" />
        <Menu />
      </aside>
      <Drawer open={open} side="left" title="Menu" onClose={onClose}>
        <Menu />
      </Drawer>
    </>
  )
}
