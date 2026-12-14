import { useCallback } from 'react'
import { api } from './api.js'
import { useLoad } from './useLoad.js'
import { insightsPath } from './period.js'

// What the month pages show: the month's live figures (/insights) and where the month stands
// (/months/<month>: checklist, closed or not, the snapshot taken at the close). A closed
// month's figures are the snapshot's, so they read the same whatever happens to rules later;
// the pace and the trend are always live (a closed month's rows are locked, so they agree).
// The state waits for the live answer, which names the month shown (the server's latest when
// the one asked for has no payments), so each is asked once.
export function useMonthData(requestMonth, ready = true) {
  const insights = useLoad(useCallback(() => api.get(insightsPath(requestMonth)), [requestMonth]), { enabled: ready })
  const shown = insights.data?.month ?? null
  const state = useLoad(useCallback(() => api.get(`/months/${shown}`), [shown]), { enabled: Boolean(shown) })
  const snapshot = state.data?.state === 'closed' ? state.data.summary?.figures : null
  const figures = snapshot ? { ...insights.data, ...snapshot } : insights.data
  const reload = () => { insights.reload(); state.reload() }
  return { insights, state, shown, figures, snapshot: Boolean(snapshot), reload }
}
