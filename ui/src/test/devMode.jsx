import { DevModeContext } from '../contexts/DevModeContext.jsx'

// Renders its children with dev mode on, without a /config call.
const ON = { devMode: true, setDevMode: () => {} }
export function DevModeOn({ children }) {
  return <DevModeContext.Provider value={ON}>{children}</DevModeContext.Provider>
}
