import { describe, expect, it } from 'vitest'
import { checkGroups } from './checkGroups.js'
import sentences from './serverReasons.json'

const reasonShown = reason => checkGroups([{
  group_key: 'a|debit', transaction_id: 't', category: 'Food & Dining', subcategory: null, amount: 1, payee: 'Meadow Bakery',
  suggestions: [{ category: 'Food & Dining', subcategory: null, reason }],
}])[0].reason

describe('the reason on a Check row', () => {
  it.each(sentences.tells)('shows %s', reason => expect(reasonShown(reason)).toBe(reason))
  it.each(sentences.silent)('leaves out %s', reason => expect(reasonShown(reason)).toBeNull())
})
