import { describe, it, expect } from 'vitest'
import { closeReason, closedMessage, learnedSentence, stepsDone } from './months.js'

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
    [0, 'No payee needed teaching this month.'],
    [1, '1 payee will sort itself from now on.'],
    [6, '6 payees will sort themselves from now on.'],
  ])('%s payees', (n, words) => expect(learnedSentence({ count: n })).toBe(words))
})

describe('closeReason', () => {
  it('is empty when every step is done', () => expect(closeReason(open())).toBe(''))
  it('names the first step still open, in words', () => {
    expect(closeReason(open({ statements: { done: false, accounts: [{ name: 'A' }] } }))).toMatch(/statements covering the whole month/)
    expect(closeReason(open({ uncategorised: { done: false, count: 1, amount: 5 } }))).toBe('Sort the 1 payment with no category to close it.')
    expect(closeReason(open({ to_confirm: { done: false, count: 2 } }))).toBe('Check the 2 guesses waiting in To sort to close it.')
    expect(closeReason(open({ month_over: { done: false, days_left: 1 } }))).toBe('The month is not over yet: 1 day still to come.')
  })
  it('counts the steps done', () => {
    expect(stepsDone(open({ to_confirm: { done: false, count: 2 }, month_over: { done: false, days_left: 3 } }))).toBe(2)
  })
})
