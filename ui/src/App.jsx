import { lazy, Suspense } from 'react'
import { HashRouter, Routes, Route, Navigate } from 'react-router-dom'
import { ToastProvider } from './contexts/ToastContext.jsx'
import { LedgerProvider } from './contexts/LedgerContext.jsx'
import { PrivacyProvider } from './contexts/PrivacyContext.jsx'
import { PeriodProvider } from './contexts/PeriodContext.jsx'
import { AnnotationJobProvider } from './contexts/AnnotationJobContext.jsx'
import { AddQueueProvider } from './contexts/AddQueueContext.jsx'
import { ApprovalsProvider } from './contexts/ApprovalsContext.jsx'
import { DevModeProvider } from './contexts/DevModeContext.jsx'
import { ChatProvider } from './contexts/ChatContext.jsx'
import { DemoDataProvider } from './contexts/DemoDataContext.jsx'
import { MonthStatesProvider } from './contexts/MonthStatesContext.jsx'
import { ROUTER_FUTURE } from './lib/routerFuture.js'
import { InsightsRedirect, LegacyRedirects } from './lib/legacyRoutes.jsx'
import Layout from './components/Layout.jsx'
import TokenGate from './components/TokenGate.jsx'
import NotFound from './pages/NotFound.jsx'
import { Page, Skeleton } from './components/ui'

// Route-level code splitting: each page is its own chunk, so the ~150 KB
// Chart.js bundle only loads on the pages that render a chart (This month, Money Map, Settings) instead of on every route including Check.
const MoneyMap = lazy(() => import('./pages/MoneyMap.jsx'))
const Month = lazy(() => import('./pages/Month.jsx'))
const Year = lazy(() => import('./pages/Year.jsx'))
const MonthSummary = lazy(() => import('./pages/MonthSummary.jsx'))
const Transactions = lazy(() => import('./pages/Transactions.jsx'))
const ReviewQueue = lazy(() => import('./pages/ReviewQueue.jsx'))
const People = lazy(() => import('./pages/People.jsx'))
const Upload = lazy(() => import('./pages/Upload.jsx'))
const Add = lazy(() => import('./pages/Add.jsx'))
const Settings = lazy(() => import('./pages/Settings.jsx'))
const Ask = lazy(() => import('./pages/Ask.jsx'))

// A page's own code is still arriving: bars where its title and first block will be.
function PageFallback() {
  return (
    <Page>
      <Skeleton label="Loading the page" lines={3} className="max-w-xl" />
    </Page>
  )
}

export default function App() {
  return (
    <TokenGate>
    <PrivacyProvider>
    <ToastProvider>
      <DevModeProvider>
      <LedgerProvider>
      <PeriodProvider>
      <AnnotationJobProvider>
      <DemoDataProvider>
      <MonthStatesProvider>
      <AddQueueProvider>
      <ApprovalsProvider>
      <ChatProvider>
      <HashRouter future={ROUTER_FUTURE}>
        <Routes>
          <Route path="/" element={<Layout />}>
            <Route index element={<Navigate to="/month" replace />} />
            <Route path="month" element={<Suspense fallback={<PageFallback />}><Month /></Suspense>} />
            <Route path="month/:month" element={<Suspense fallback={<PageFallback />}><Month /></Suspense>} />
            <Route path="month/:month/summary" element={<Suspense fallback={<PageFallback />}><MonthSummary /></Suspense>} />
            <Route path="money-map/:month?" element={<Suspense fallback={<PageFallback />}><MoneyMap /></Suspense>} />
            <Route path="money-map/year/:year?" element={<Suspense fallback={<PageFallback />}><Year /></Suspense>} />
            <Route path="transactions" element={<Suspense fallback={<PageFallback />}><Transactions /></Suspense>} />
            <Route path="check" element={<Suspense fallback={<PageFallback />}><ReviewQueue /></Suspense>} />
            <Route path="people" element={<Suspense fallback={<PageFallback />}><People /></Suspense>} />
            <Route path="people/groups" element={<Suspense fallback={<PageFallback />}><People view="groups" /></Suspense>} />
            <Route path="statements" element={<Suspense fallback={<PageFallback />}><Upload /></Suspense>} />
            <Route path="add" element={<Suspense fallback={<PageFallback />}><Add /></Suspense>} />
            <Route path="ask/:id?" element={<Suspense fallback={<PageFallback />}><Ask /></Suspense>} />
            <Route path="insights" element={<InsightsRedirect />} />
            <Route path="settings/:view?" element={<Suspense fallback={<PageFallback />}><Settings /></Suspense>} />
            {LegacyRedirects()}
            <Route path="*" element={<NotFound />} />
          </Route>
        </Routes>
      </HashRouter>
      </ChatProvider>
      </ApprovalsProvider>
      </AddQueueProvider>
      </MonthStatesProvider>
      </DemoDataProvider>
      </AnnotationJobProvider>
      </PeriodProvider>
      </LedgerProvider>
      </DevModeProvider>
    </ToastProvider>
    </PrivacyProvider>
    </TokenGate>
  )
}
