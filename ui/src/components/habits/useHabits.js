import { useCallback } from 'react'
import { api } from '../../lib/api.js'
import { useLoad } from '../../lib/useLoad.js'
import { insightsPath } from '../../lib/period.js'

export function useHabits(months, accountId, ready) {
  return useLoad(useCallback(() => {
    const account = accountId ? `&account_id=${encodeURIComponent(accountId)}` : ''
    return api.get(`/insights/habits?months=${months}${account}`)
  }, [months, accountId]), { enabled: ready })
}

// One chosen month in full: the figures This month shows for it. A closed month's are the
// ones kept when it was closed, which are of all accounts together, so one account reads live.
export function useMonthDetail(month, accountId, ready) {
  const load = useCallback(async () => {
    const [live, state] = await Promise.all([
      api.get(insightsPath(month, accountId)),
      accountId ? null : api.get(`/months/${month}`),
    ])
    const closed = state?.state === 'closed'
    return { month, closed, figures: closed && state.summary?.figures ? { ...live, ...state.summary.figures } : live }
  }, [month, accountId])
  const detail = useLoad(load, { enabled: ready && Boolean(month) })
  // The answer for the month asked about before is no answer for this one.
  return { ...detail, data: detail.data?.month === month ? detail.data : null }
}
