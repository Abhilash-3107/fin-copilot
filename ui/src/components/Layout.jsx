import { useRef } from 'react'
import { Outlet, useLocation } from 'react-router-dom'
import Sidebar from './Sidebar.jsx'
import BottomBar from './BottomBar.jsx'
import AnnotationProgress from './AnnotationProgress.jsx'
import ApprovalCard from './ApprovalCard.jsx'
import CommandPalette from './CommandPalette.jsx'
import ShortcutSheet from './ShortcutSheet.jsx'
import ErrorBoundary from './ErrorBoundary.jsx'
import DemoBanner from './DemoBanner.jsx'
import InlineError from './ui/InlineError.jsx'
import { useAddQueue } from '../contexts/AddQueueContext.jsx'
import { useAnnotationJob } from '../contexts/AnnotationJobContext.jsx'
import { useLedger } from '../contexts/LedgerContext.jsx'
import { useMediaQuery } from '../lib/useMediaQuery.js'

// From Tailwind's `nav` breakpoint up, the menu is at the side. The width is defined once, as
// --breakpoint-nav in index.css; a media query cannot read a variable, so it is read off the root.
function sideMenuQuery() {
  return `(min-width: ${getComputedStyle(document.documentElement).getPropertyValue('--breakpoint-nav').trim()})`
}

export default function Layout() {
  const { job } = useAnnotationJob()
  const { entries } = useAddQueue()
  const { error: ledgerError, reload: reloadLedger } = useLedger()
  const { pathname } = useLocation()
  const mainRef = useRef(null)
  const sideMenu = useMediaQuery(sideMenuQuery())

  // The skip link is a hash link, and this app routes on the hash, so it must not
  // navigate: it only moves focus. The next Tab then starts inside the page.
  function skip(event) {
    event.preventDefault()
    mainRef.current?.focus()
  }

  return (
    <div data-app-shell className="flex h-dvh overflow-hidden bg-ground text-ink">
      <a
        href="#main"
        onClick={skip}
        className="sr-only focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:z-toast focus:rounded-control focus:bg-accent focus:px-3 focus:py-2 focus:text-sm focus:font-medium focus:text-on-accent"
      >
        Skip to main content
      </a>
      {sideMenu && <Sidebar />}
      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        <DemoBanner />
        {/* With the card in the corner, the page's last controls can be scrolled clear of it. */}
        <main id="main" ref={mainRef} tabIndex={-1} style={sideMenu ? { paddingBottom: 'var(--approval-space, 0px)' } : undefined} className="relative flex-1 overflow-y-auto bg-ground [container-type:size] focus:outline-none">
          {/* Statements shows its own list, with its own Retry. */}
          {ledgerError && pathname !== '/statements' && (
            <InlineError what="your accounts" error={ledgerError} onRetry={reloadLedger} compact className="px-4 pt-3 nav:px-10" />
          )}
          {/* Keyed on the route so navigating to another page clears a caught error. */}
          <ErrorBoundary resetKey={pathname}>
            <Outlet />
          </ErrorBoundary>
        </main>
        {/* The adding screen shows its own progress; away from it, this speaks for the
            files too. On a phone it is a line between the page and the bar. */}
        {(pathname !== '/add' || (entries.length === 0 && !job?.statement_id)) && <AnnotationProgress job={job} files={entries} slim={!sideMenu} />}
        <ApprovalCard floating={sideMenu} />
        {!sideMenu && <BottomBar />}
      </div>
      <CommandPalette />
      <ShortcutSheet />
    </div>
  )
}
