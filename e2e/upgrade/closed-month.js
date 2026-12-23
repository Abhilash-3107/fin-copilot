// The part of J15 about a month the user closed: closing one on the old release, and what the
// upgraded app says and does about it. What must hold is in invariants.js.

/** The month the statements ledger can close: every account has it whole, and it is over on the ledger's day. */
export const CLOSED_MONTH = '2026-10'

/**
 * Finish the month as a person does (share one payment in a group, label what has no category, confirm
 * each guess), then close it, reopen it and close it for good. The month then holds one of everything
 * the lock protects: payments, labels, a pair of transfers (they paired by themselves) and a group member.
 */
export async function closeTheMonth(api, { person, month = CLOSED_MONTH }) {
  const inMonth = (t) => t.txn_date.startsWith(month)
  const rows = await api.get('/transactions?include=annotation&limit=1000')
  const group = await api.post('/groups', { name: 'Shared bill' })
  const shared = rows.find((t) => inMonth(t) && t.debit_credit === 'debit' && !t.transfer)
  await api.post(`/groups/${group.id}/members`, { transaction_id: shared.id, people: [person], txn_type: 'split' })
  for (const t of rows.filter((t) => inMonth(t) && !t.annotation_id)) {
    await api.post('/annotations', { transaction_id: t.id, category: 'Shopping', subcategory: 'General Retail', source: 'manual', confidence: 1 })
  }
  for (const item of (await api.get('/annotations/review-queue')).filter(inMonth)) {
    await api.post(`/annotations/${item.annotation_id}/confirm`, { category: item.category })
  }
  const { state, checklist } = await api.get(`/months/${month}`)
  if (state !== 'ready') throw new Error(`${month} should be ready to close, it is ${state}: ${JSON.stringify(checklist)}`)
  await api.post(`/months/${month}/close`)
  await api.post(`/months/${month}/reopen`)
  await api.post(`/months/${month}/close`)
}

/** The code the server refuses a change with, or 'accepted'. */
async function answerTo(change) {
  try {
    await change()
    return 'accepted'
  } catch (error) {
    const body = /-> 409: (\{.*\})$/s.exec(error.message)
    if (!body) throw error
    return JSON.parse(body[1]).code ?? 'conflict'
  }
}

/** What the app says changed in a month; null from a release that predates the question. */
async function changesOf(api, month) {
  try {
    return await api.get(`/months/${month}/changes`)
  } catch (error) {
    if (/-> 404:/.test(error.message)) return null
    throw error
  }
}

/**
 * What the app says about each closed month, and its answer to each change a person could try on it.
 * It tries for real, so call it after every other reading of the ledger.
 */
export async function closedMonthsInTheApp(api) {
  const { months } = await api.get('/months')
  const rows = await api.get('/transactions?include=annotation&limit=1000')
  const groups = await Promise.all((await api.get('/groups')).map(({ id }) => api.get(`/groups/${id}`)))
  const found = {}
  for (const { month, state, summary } of months.filter((m) => m.state === 'closed')) {
    const mine = rows.filter((t) => t.txn_date.startsWith(month))
    const labelled = mine.find((t) => t.annotation_id)
    const paired = mine.find((t) => t.transfer)
    const group = groups.find((g) => g.members.some((m) => m.txn_date.startsWith(month)))
    const member = group?.members.find((m) => m.txn_date.startsWith(month))
    found[month] = {
      state,
      summary,
      changes: await changesOf(api, month),
      answers: {
        relabel: await answerTo(() => api.patch(`/annotations/${labelled.annotation_id}`, { category: 'Travel' })),
        unpair: await answerTo(() => api.post('/transfers/unpair', { transaction_id: paired.id })),
        'leave group': await answerTo(() => api.delete(`/groups/${group.id}/members/${member.transaction_id}`)),
        'delete statement': await answerTo(() => api.delete(`/statements/${labelled.statement_id}`)),
      },
    }
  }
  return found
}
