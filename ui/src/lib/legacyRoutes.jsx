import { MONTH_PATTERN } from './months.js'
import { Navigate, Route, useLocation, useSearchParams } from 'react-router-dom'

// The screens that were renamed in R6: old path (no slash) to the new one. Bookmarks,
// deep links and links in older versions keep working: the query string and hash
// travel with the redirect, so /transactions?category=Food lands on a filtered Ledger.
export const LEGACY_REDIRECTS = {
  dashboard: '/month',
  review: '/sort',
  transactions: '/ledger',
  upload: '/statements',
  groups: '/people/groups',
}

function Renamed({ to }) {
  const { search, hash } = useLocation()
  return <Navigate to={{ pathname: to, search, hash }} replace />
}

// Money Map is gone: its figures are on This month. /insights?month=2026-10 lands on
// /month/2026-10; with no month, on /month. Other params are dropped (the account filter
// has no place on This month).
export function InsightsRedirect() {
  const [params] = useSearchParams()
  const month = params.get('month')
  const to = month && MONTH_PATTERN.test(month) ? `/month/${month}` : '/month'
  return <Navigate to={to} replace />
}

// Routes for <Routes>; a function, not a component, because <Routes> only reads
// <Route> elements that are its direct children.
export function LegacyRedirects() {
  return Object.entries(LEGACY_REDIRECTS).map(([from, to]) => (
    <Route key={from} path={from} element={<Renamed to={to} />} />
  ))
}

// One view per section of Settings, in the order the list shows them.
export const SETTINGS_VIEWS = [
  { id: 'model', label: 'Model' },
  { id: 'sorting', label: 'Sorting' },
  { id: 'categories', label: 'Categories' },
  { id: 'rules', label: 'Rules' },
  { id: 'data', label: 'Data' },
  { id: 'developer', label: 'Developer' },
]
export const DEFAULT_SETTINGS_VIEW = 'model'

// What /settings?tab=<old id> opened, by its view. 'insights' was the old name of the
// sorting tab.
const OLD_TABS = {
  general: 'developer',
  ai: 'model',
  teach: 'sorting',
  insights: 'sorting',
  categories: 'categories',
  rules: 'rules',
  data: 'data',
}

// The view an old /settings?tab=<id> link named (the first view when it named none, or
// one that does not exist). Settings applies it, so the page stays mounted.
export function settingsViewForTab(tab) {
  return Object.hasOwn(OLD_TABS, tab) ? OLD_TABS[tab] : DEFAULT_SETTINGS_VIEW
}
