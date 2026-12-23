import { describe, it, expect } from 'vitest'
import { closeBlocker, closedMessage, learnedSentence, stepsDone } from './months.js'

const open = (over = {}) => ({
  statements: { done: true, accounts: [{ name: 'A' }] },
  uncategorised: { done: true, count: 0, amount: 0 },
  to_confirm: { done: true, count: 0 },
  month_over: { done: true, days_left: 0 },
  ...over,
})

describe('closedMessage', () => {
  it('names the month', () => expect(closedMessage('2026-10')).toBe('October is closed. Reopen it to change this.'))
})

describe('learnedSentence', () => {
  it.each([
    [0, 'No new payee to remember this month.'],
    [1, '1 payee will be categorised on its own from now on.'],
    [6, '6 payees will be categorised on their own from now on.'],
  ])('%s payees', (n, words) => expect(learnedSentence({ count: n })).toBe(words))
})

describe('closeBlocker', () => {
  const blocker = over => closeBlocker(open(over), '2026-10')
  it('is nothing when only guesses are open', () => expect(blocker({ to_confirm: { done: false, count: 9 } })).toBeNull())
  it('asks for a statement when the month has none', () => {
    expect(blocker({ statements: { done: false, accounts: [] } })).toMatchObject({ to: '/add', action: 'Add a statement' })
  })
  it('names the transactions with no category, in the singular too', () => {
    expect(blocker({ uncategorised: { done: false, count: 1, amount: 5 } }))
      .toEqual({ text: 'October can close once 1 transaction has a category.', to: '/check', action: 'Categorise it' })
  })
  it('counts the steps done', () => {
    expect(stepsDone(open({ to_confirm: { done: false, count: 2 }, month_over: { done: false, days_left: 3 } }))).toBe(2)
  })
})
