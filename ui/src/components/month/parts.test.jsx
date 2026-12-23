import { describe, it, expect } from 'vitest'
import { commitments, commitmentStatus } from './parts.jsx'

const rec = (name, amount, paid_on = null, day = 5) => ({ name, amount, active: true, cadence: 'monthly', keys: [name.toUpperCase()], paid_on, usual_day: day })
const text = c => commitmentStatus(c).text.replace(/\u00a0/g, ' ').replace(/\u2060/g, '')

describe('Monthly commitments', () => {
  it('is one row per payee, largest first, leaving out what stopped or is not monthly', () => {
    const rows = commitments([
      rec('Gym', 900), rec('Fund', 5000, '2026-10-02'), rec('Fund', 7000),
      { ...rec('Old', 100), active: false }, { ...rec('Yearly', 100), cadence: 'yearly' },
    ])
    expect(rows.map(r => [r.name, r.amount, r.units, r.paid])).toEqual([['Fund', 12000, 2, 1], ['Gym', 900, 1, 0]])
  })

  it('says paid with its date, still to come, or not paid once the month is over', () => {
    const [paid, waiting, part] = [
      commitments([rec('Rent', 20000, '2026-10-01')])[0],
      commitments([rec('Maid', 2000, null, 3)])[0],
      commitments([rec('Fund', 5000, '2026-10-02'), rec('Fund', 7000, null, 21)])[0],
    ]
    expect(text(paid)).toBe('Paid 1 Oct')
    expect(text(waiting)).toBe('Still to come, around the 3rd')
    expect(text(part)).toBe('1 of 2 paid, the rest around the 5th')
    expect(commitmentStatus(waiting, { over: true, month: '2026-10' }).text).toBe('Not paid in October')
    expect(commitmentStatus(part, { over: true, month: '2026-10' }).text).toBe('1 of 2 paid in October')
  })
})
