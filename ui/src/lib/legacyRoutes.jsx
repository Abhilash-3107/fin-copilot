import { Navigate, Route, useLocation, useSearchParams } from 'react-router-dom'

// The screens that were renamed in R6: old path (no slash) to the new one. Bookmarks,
// deep links and links in older versions keep working: the query string and hash
// travel with the redirect, so /transactions?category=Food lands on a filtered Ledger.
export const LEGACY_REDIRECTS = {
  dashboard: '/month',
  review: '/sort',
  transactions: '/ledger',
  upload: '/statements',
}

function Renamed({ to }) {
  const { search, hash } = useLocation()
  return <Navigate to={{ pathname: to, search, hash }} replace />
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

// /settings itself: the first view, or the view an old ?tab= link named.
export function SettingsRedirect() {
  const [params] = useSearchParams()
  const tab = params.get('tab')
  const view = Object.hasOwn(OLD_TABS, tab) ? OLD_TABS[tab] : DEFAULT_SETTINGS_VIEW
  return <Navigate to={`/settings/${view}`} replace />
}
