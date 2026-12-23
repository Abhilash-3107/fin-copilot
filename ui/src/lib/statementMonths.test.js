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
  it('holds a month several files share once', () => {
    const one = { id: 'a', statement_month: '2026-03' }
    const two = { id: 'b', statement_month: '2026-03' }
    expect(monthsWithStatements([one, two])).toEqual([{ month: '2026-03', statements: [one, two] }])
    expect(monthsWithStatements([])).toEqual([])
  })
})
