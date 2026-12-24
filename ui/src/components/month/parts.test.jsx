import { describe, it, expect } from 'vitest'
import { render, cleanup } from '@testing-library/react'
import { PrivacyProvider } from '../../contexts/PrivacyContext.jsx'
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

describe('a payee charged another amount', () => {
  const instead = (amount, date) => ({ charged_instead: { amount, date } })
  const shown = (rows, options = { over: true, month: '2026-11' }) => {
    const { container } = render(<PrivacyProvider><p>{commitmentStatus(commitments(rows)[0], options).text}</p></PrivacyProvider>)
    const words = container.textContent.replace(/\u00a0/g, ' ')
    cleanup()
    return words
  }

  it('says what was charged, instead of not paid or still to come', () => {
    const rows = [{ ...rec('Netflix', 649), ...instead(799, '2026-11-05') }]
    expect(shown(rows)).toBe('Charged ₹799 on 5 Nov')
    expect(shown(rows, { over: false, month: '2026-11' })).toBe('Charged ₹799 on 5 Nov')
  })

  it('keeps paise, and says one charge once however many units name it', () => {
    const one = instead(17.7, '2026-11-05')
    expect(shown([{ ...rec('Fund', 10), ...one }, { ...rec('Fund', 12), ...one }])).toBe('Charged ₹17.70 on 5 Nov')
    expect(shown([{ ...rec('Fund', 10), ...instead(11, '2026-11-05') }, { ...rec('Fund', 20), ...instead(21, '2026-11-07') }]))
      .toBe('Charged ₹11 on 5 Nov and ₹21 on 7 Nov')
    expect(shown([rec('Fund', 10, '2026-11-02'), { ...rec('Fund', 20), ...instead(21, '2026-11-07') }])).toBe('Charged ₹21 on 7 Nov')
  })

  it('keeps today\'s words unless every unpaid unit has one, or without the field', () => {
    expect(shown([{ ...rec('Fund', 10), ...instead(11, '2026-11-05') }, rec('Fund', 20)])).toBe('Not paid in November')
    expect(shown([{ ...rec('Netflix', 649), charged_instead: null }])).toBe('Not paid in November')
    expect(shown([rec('Netflix', 649)])).toBe('Not paid in November')
    expect(shown([{ ...rec('Netflix', 649, '2026-11-05'), ...instead(799, '2026-11-06') }])).toBe('Paid 5 Nov')
  })

  it('masks the amount when amounts are hidden', () => {
    localStorage.setItem('fc_privacy_hidden', '1')
    const { container } = render(<PrivacyProvider><p>{commitmentStatus(commitments([{ ...rec('Netflix', 649), ...instead(799, '2026-11-05') }])[0]).text}</p></PrivacyProvider>)
    expect(container.querySelector('[data-privacy-mask]')).toHaveTextContent('₹799')
    localStorage.clear()
  })
})
