import { useCallback, useRef, useState } from 'react'
import { Outlet, useLocation } from 'react-router-dom'
import Sidebar from './Sidebar.jsx'
import TopBar from './TopBar.jsx'
import AnnotationProgress from './AnnotationProgress.jsx'
import CommandPalette from './CommandPalette.jsx'
import ShortcutSheet from './ShortcutSheet.jsx'
import ErrorBoundary from './ErrorBoundary.jsx'
import DemoBanner from './DemoBanner.jsx'
import InlineError from './ui/InlineError.jsx'
import { useAnnotationJob } from '../contexts/AnnotationJobContext.jsx'
import { useLedger } from '../contexts/LedgerContext.jsx'

export default function Layout() {
  const { job } = useAnnotationJob()
  const { error: ledgerError, reload: reloadLedger } = useLedger()
  const { pathname } = useLocation()
  // The menu drawer, only meaningful below lg; a route change closes it.
  const [navOpen, setNavOpen] = useState(false)
  const mainRef = useRef(null)
  const closeNav = useCallback(() => setNavOpen(false), [])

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
        className="sr-only focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:z-toast focus:rounded-control focus:bg-primary focus:px-3 focus:py-2 focus:text-sm focus:font-medium focus:text-on-primary"
      >
        Skip to main content
      </a>
      <Sidebar open={navOpen} onClose={closeNav} />
      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        <DemoBanner />
        <TopBar onMenu={() => setNavOpen(true)} />
        <main id="main" ref={mainRef} tabIndex={-1} className="relative flex-1 overflow-y-auto bg-ground [container-type:size] focus:outline-none">
          {/* Statements shows its own list, with its own Retry. */}
          {ledgerError && pathname !== '/statements' && (
            <InlineError what="your accounts" error={ledgerError} onRetry={reloadLedger} compact className="px-4 pt-3 sm:px-8" />
          )}
          {/* Keyed on the route so navigating to another page clears a caught error. */}
          <ErrorBoundary resetKey={pathname}>
            <Outlet />
          </ErrorBoundary>
        </main>
      </div>
      <AnnotationProgress job={job} />
      <CommandPalette />
      <ShortcutSheet />
    </div>
  )
}
