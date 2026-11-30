import { Eye, EyeOff, Keyboard, Menu, Search } from 'lucide-react'
import { Link } from 'react-router-dom'
import { usePrivacy } from '../contexts/PrivacyContext.jsx'
import { modKeyLabel, openPalette, openShortcuts } from '../lib/shortcuts.js'
import { Button, COLUMN, IconButton, Kbd, Tooltip } from './ui'
import { cx } from './ui/cx.js'

export default function TopBar({ onMenu }) {
  const { hidden, toggle } = usePrivacy()
  const mod = modKeyLabel()

  return (
    <header className="h-12 shrink-0 border-b border-border bg-ground pointer-coarse:h-14">
      {/* The same column as every Page, so the bar lines up with the title and the blocks under it. */}
      <div className={cx(COLUMN, 'flex h-full items-center gap-2')}>
        <IconButton icon={Menu} label="Open menu" onClick={onMenu} className="-ml-2 lg:hidden" />
        {/* The rail carries the name from lg up; below that it lives here. Without the
            Mark: its ledger rules read as a second hamburger next to the menu button. */}
        <Link to="/dashboard" className="rounded-control font-medium text-ink lg:hidden">
          Finance Copilot
        </Link>
        {/* A visible way into the command palette; Cmd/Ctrl+K does the same. */}
        <button
          type="button"
          onClick={openPalette}
          aria-label="Search"
          className="ml-auto flex h-9 items-center gap-2 rounded-control border border-control bg-surface px-3 text-sm text-muted transition-colors duration-base hover:bg-raised hover:text-ink pointer-coarse:h-11 md:w-80 lg:ml-0"
        >
          <Search size={16} aria-hidden="true" className="shrink-0" />
          <span className="hidden flex-1 truncate text-left md:inline">Search</span>
          <span className="hidden md:inline"><Kbd>{mod === 'Ctrl' ? 'Ctrl K' : '⌘K'}</Kbd></span>
        </button>
        <div className="hidden flex-1 lg:block" />
        <Tooltip content="Keyboard shortcuts (?)" position="left" className="inline-flex max-md:hidden">
          <IconButton icon={Keyboard} label="Keyboard shortcuts" onClick={openShortcuts} />
        </Tooltip>
        <Tooltip content={`${hidden ? 'Show' : 'Hide'} all amounts (Shift+P)`} position="left">
          <Button
            size="sm"
            icon={hidden ? EyeOff : Eye}
            onClick={toggle}
            aria-label={hidden ? 'Show amounts' : 'Hide amounts'}
            aria-pressed={hidden}
            className={hidden ? 'bg-active' : ''}
          >
            {hidden ? 'Amounts hidden' : 'Amounts'}
          </Button>
        </Tooltip>
      </div>
    </header>
  )
}
