import { MONTH_PATTERN } from './months.js'
import { Navigate, Route, useLocation, useSearchParams } from 'react-router-dom'

// The screens that were renamed: old path (no slash) to the new one. Bookmarks,
// deep links and links in older versions keep working: the query string and hash
// travel with the redirect, so /ledger?category=Food lands on filtered Transactions.
export const LEGACY_REDIRECTS = {
  dashboard: '/month',
  review: '/check',
  sort: '/check',
  ledger: '/transactions',
  upload: '/statements',
  groups: '/people/groups',
  more: '/month', // once a screen, now a sheet over whichever screen is open
}

function Renamed({ to }) {
  const { search, hash } = useLocation()
  return <Navigate to={{ pathname: to, search, hash }} replace />
}

// Money Map is back under its own path: /insights?month=2026-10 lands on
// /money-map/2026-10; with no month, on /money-map. Other params are dropped (the account
// filter has no place there).
export function InsightsRedirect() {
  const [params] = useSearchParams()
  const month = params.get('month')
  const to = month && MONTH_PATTERN.test(month) ? `/money-map/${month}` : '/money-map'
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
  { id: 'categorising', label: 'Categorising' },
  { id: 'categories', label: 'Categories' },
  { id: 'rules', label: 'Payees and rules' },
  { id: 'assistant', label: 'Assistant' },
  { id: 'changes', label: 'Changes' },
  { id: 'data', label: 'Your data' },
  { id: 'appearance', label: 'Appearance' },
]
export const DEFAULT_SETTINGS_VIEW = 'categorising'

// Addresses of views that are now part of another one.
const MOVED_VIEWS = { model: 'categorising', sorting: 'categorising', developer: 'categorising' }

// What /settings?tab=<old id> opened, by its view. 'insights' was the old name of the
// sorting tab.
const OLD_TABS = {
  general: 'categorising',
  ai: 'categorising',
  teach: 'categorising',
  insights: 'categorising',
  categories: 'categories',
  rules: 'rules',
  data: 'data',
}

// The view an old /settings?tab=<id> or /settings/<id> link meant (the first view when it
// named none, or one that does not exist). Settings applies it, so the page stays mounted.
export function settingsViewFor(view, tab) {
  const [table, key] = view ? [MOVED_VIEWS, view] : [OLD_TABS, tab]
  return Object.hasOwn(table, key) ? table[key] : DEFAULT_SETTINGS_VIEW
}
