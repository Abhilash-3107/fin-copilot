import { describe, it, expect } from 'vitest'
import { couldnt, errorReason } from './errors.js'

describe('errorReason', () => {
  it('gives the server reason for a refused request', () => {
    expect(errorReason(Object.assign(new Error('Pick a month'), { status: 422 }))).toBe('Pick a month')
  })

  it('says nothing useful-sounding for a server crash', () => {
    expect(errorReason(Object.assign(new Error('Internal Server Error'), { status: 500 }))).toBe('')
  })

  it('says the app did not answer when the request never got there', () => {
    expect(errorReason(new TypeError('Failed to fetch'))).toBe("Finance Copilot isn't answering.")
  })

  it('has no reason when there is no error', () => {
    expect(errorReason(null)).toBe('')
  })
})

describe('couldnt', () => {
  it('says what could not be done, then the reason', () => {
    expect(couldnt('save', Object.assign(new Error('Pick a month'), { status: 422 }))).toBe("Couldn't save. Pick a month")
  })

  it('leaves out a reason that is only a server crash', () => {
    expect(couldnt('save', Object.assign(new Error('Internal Server Error'), { status: 500 }))).toBe("Couldn't save.")
  })

  it('says the app did not answer when the request never got there', () => {
    expect(couldnt('save', new TypeError('Failed to fetch'))).toBe("Couldn't save. Finance Copilot isn't answering.")
  })
})

describe('a write into a closed month', () => {
  const refused = body => Object.assign(new Error('That payment is in a closed month. Reopen the month to change it.'), { status: 409, body })

  it('shows the answer the server wrote when it names the month', () => {
    const body = { code: 'month_closed', month: '2026-10', detail: 'October 2026 is closed. Reopen it to add this statement.' }
    expect(couldnt('save', refused(body))).toBe("Couldn't save. October 2026 is closed. Reopen it to add this statement.")
  })

  it('names the month the caller knows when the server could not', () => {
    expect(couldnt('save', refused({ code: 'month_closed' }), '2026-10')).toBe("Couldn't save. October is closed. Reopen it to change this.")
  })

  it('says the generic wording when the server could not tell which month', () => {
    expect(errorReason(refused({ code: 'month_closed' }))).toBe('That month is closed. Reopen it to change this.')
  })

  it('leaves other conflicts to the server words', () => {
    expect(errorReason(Object.assign(new Error('Already closed.'), { status: 409, body: { code: 'already_closed' } }))).toBe('Already closed.')
  })
})
