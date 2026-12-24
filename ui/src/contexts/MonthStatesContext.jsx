import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react'
import { api } from '../lib/api.js'
import { useOnUndone } from '../lib/undone.js'

// Where each month stands (open, ready, closed), fetched once for the screens that mark or
// lock a month: the period picker, the Ledger, the payment drawer. It is the list of
// GET /api/months. A page that closes or reopens a month calls `reload` so every screen
// agrees. Without a provider (a test of one component) every month reads as open.
const NONE = { states: {}, current: null, loading: false, error: null, reload: () => {}, isClosed: () => false }
const MonthStatesCtx = createContext(NONE)

export function MonthStatesProvider({ children }) {
  const [state, setState] = useState({ states: {}, current: null, loading: true, error: null })

  const reload = useCallback(async () => {
    try {
      const data = await api.get('/months')
      const states = {}
      for (const m of data.months ?? []) states[m.month] = m.state
      setState({ states, current: data.current ?? null, loading: false, error: null })
    } catch (error) {
      setState(prev => ({ ...prev, loading: false, error }))
    }
  }, [])

  useEffect(() => { reload() }, [reload])
  useOnUndone(reload)
  useEffect(() => {
    window.addEventListener('fc:month-closed', reload)
    return () => window.removeEventListener('fc:month-closed', reload)
  }, [reload])

  const value = useMemo(
    () => ({ ...state, reload, isClosed: month => state.states[month] === 'closed' }),
    [state, reload],
  )
  return <MonthStatesCtx.Provider value={value}>{children}</MonthStatesCtx.Provider>
}

export const useMonthStates = () => useContext(MonthStatesCtx)
