import { describe, it, expect } from 'vitest'
import { spendRows } from './spend.js'

const figures = (categories, extras, moneyOut, guesses = 0) => ({
  verdict: { money_out: moneyOut },
  categories: categories.map(([category, net, guess = 0]) => ({ category, net, guess })),
  breakdown: { extras: extras.map(([key, label, total, guess = 0]) => ({ key, label, total, guess })) },
  guesses: { money_out: guesses },
})
const sum = rows => rows.reduce((t, r) => t + r.total, 0)

describe('spendRows', () => {
  it('lists the largest and puts the rest in one row, so the rows add up to Spent', () => {
    const rows = spendRows(figures(
      [['Housing', 500], ['Food & Dining', 300], ['Shopping', 200], ['Transport', 100], ['Health', 50], ['Travel', 20]],
      [['transfers', 'Transfers and cash', 400], ['paid_back', 'Refunds', 30]],
      1600,
    ), 5, '2026-10')
    expect(rows.map(r => r.label)).toEqual(['Housing', 'Transfers and cash', 'Food & Dining', 'Shopping', 'Transport', 'Everything else'])
    expect(sum(rows)).toBe(1600)
  })

  it('gives the rounding to Everything else, so what is shown adds up', () => {
    const rows = spendRows(figures([['A', 10.4], ['B', 10.4], ['C', 10.4]], [], 31.2), 2, '2026-10')
    expect(rows.map(r => r.total)).toEqual([10, 10, 11])
  })

  it('has no Everything else when the listed rows are all of it', () => {
    expect(spendRows(figures([['A', 10], ['B', 5]], [], 15), 5, '2026-10').map(r => r.label)).toEqual(['A', 'B'])
  })

  it('says which part of a row is a guess, the rest row taking what is left of the guesses', () => {
    const rows = spendRows(figures([['A', 100, 40], ['B', 50, 0], ['C', 30, 20]], [], 180, 60), 2, '2026-10')
    expect(rows.map(r => r.guess)).toEqual([40, 0, 20])
  })

  it('opens Money Map on a category, a transfer row too, and every category of the month for the rest', () => {
    const rows = spendRows(figures(
      [['Food & Dining', 30], ['Uncategorized', 20], ['B', 1]], [['transfers', 'Transfers and cash', 25]], 76,
    ), 3, '2026-10')
    expect(rows.map(r => r.to)).toEqual([
      '/money-map?category=Food+%26+Dining',
      '/money-map?category=transfers',
      '/transactions?category=Uncategorized&month=2026-10',
      '/money-map/2026-10?open=categories',
    ])
    expect(rows[2].label).toBe('No category')
  })
})
