import { describe, expect, it } from 'vitest'
import { monthsWithStatements, statementMonthsOf } from './statementMonths.js'

describe('statementMonthsOf', () => {
  it('is every month from the first day to the last', () => {
    expect(statementMonthsOf({ period_start: '2026-10-05', period_end: '2026-12-15' })).toEqual(['2026-10', '2026-11', '2026-12'])
  })
  it('goes by what the file prints, widened to its own transactions', () => {
    expect(statementMonthsOf({ printed_start: '2026-10-01', printed_end: '2026-10-31', period_start: '2026-10-03', period_end: '2026-10-30', last_payment: '2026-11-01' }))
      .toEqual(['2026-10', '2026-11'])
  })
  it('falls back to the statement month, and to nothing', () => {
    expect(statementMonthsOf({ statement_month: '2026-07' })).toEqual(['2026-07'])
    expect(statementMonthsOf({})).toEqual([])
  })
})

describe('monthsWithStatements', () => {
  it('lists months newest first and shows as empty only a month between two with statements', () => {
    const jan = { id: 'a', statement_month: '2026-01' }
    const mar = { id: 'b', statement_month: '2026-03' }
    expect(monthsWithStatements([mar, jan])).toEqual([
      { month: '2026-03', statements: [mar] },
      { month: '2026-02', statements: [] },
      { month: '2026-01', statements: [jan] },
    ])
  })
  it('looks back five years for a missing month, and lists older ones only if they have a statement', () => {
    const old = { id: 'a', statement_month: '1926-03' }
    const now = { id: 'b', statement_month: '2026-03' }
    const months = monthsWithStatements([now, old])
    expect(months).toHaveLength(62)
    expect(months[0]).toEqual({ month: '2026-03', statements: [now] })
    expect(months.at(-2)).toEqual({ month: '2021-03', statements: [] })
    expect(months.at(-1)).toEqual({ month: '1926-03', statements: [old] })
  })
  it('does not run one statement across a century when one of its years was read wrongly', () => {
    const odd = { id: 'a', period_start: '1926-10-01', period_end: '2026-10-31' }
    expect(statementMonthsOf(odd)).toEqual(['1926-10', '2026-10'])
    expect(monthsWithStatements([odd]).filter(m => m.statements.length === 0)).toHaveLength(60)
  })
  it('holds a month several files share once', () => {
    const one = { id: 'a', statement_month: '2026-03' }
    const two = { id: 'b', statement_month: '2026-03' }
    expect(monthsWithStatements([one, two])).toEqual([{ month: '2026-03', statements: [one, two] }])
    expect(monthsWithStatements([])).toEqual([])
  })
})
