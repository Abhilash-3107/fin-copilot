import { createContext, useContext, useEffect, useMemo, useState } from 'react'
import { api } from '../lib/api.js'

// Whether the app's internals show: which stage labelled a payment, how sure it was,
// the full reasoning trace. Dev mode (Settings) is the only switch, and every screen
// asks here, so nothing decides it on its own.
const DevModeContext = createContext({ devMode: false, setDevMode: () => {} })

export function DevModeProvider({ children }) {
  const [devMode, setDevMode] = useState(false)

  useEffect(() => {
    let stale = false
    api.get('/config')
      .then(cfg => { if (!stale) setDevMode(!!cfg?.dev_mode) })
      .catch(() => {}) // off is the safe reading when the setting did not load
    return () => { stale = true }
  }, [])

  const value = useMemo(() => ({ devMode, setDevMode }), [devMode])
  return <DevModeContext.Provider value={value}>{children}</DevModeContext.Provider>
}

// True only when dev mode is on. Outside a provider (a component drawn on its own) it is off.
export function useDevMode() {
  return useContext(DevModeContext).devMode
}

// For the Settings switch, which also keeps every other screen in step.
export function useSetDevMode() {
  return useContext(DevModeContext).setDevMode
}

export { DevModeContext }
