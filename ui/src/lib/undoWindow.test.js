import { describe, it, expect } from 'vitest'
import { canStillUndo } from './undoWindow.js'

const HOUR = 60 * 60 * 1000
const RETAIN = { days: 1, answers: 3 }
const entries = [0, 1, 2, 3].map(n => ({ at: n * HOUR }))

describe('canStillUndo', () => {
  it('is true for a recent answer among the newest few', () => {
    expect(canStillUndo(entries, 3, 4 * HOUR, RETAIN)).toBe(true)
    expect(canStillUndo(entries, 1, 4 * HOUR, RETAIN)).toBe(true)
  })

  it('is false once more answers than the server keeps have come after it', () => {
    expect(canStillUndo(entries, 0, 4 * HOUR, RETAIN)).toBe(false)
  })

  it('is false once the answer is a day old', () => {
    expect(canStillUndo(entries, 3, 3 * HOUR + 24 * HOUR, RETAIN)).toBe(false)
    expect(canStillUndo(entries, 3, 3 * HOUR + 24 * HOUR - 1, RETAIN)).toBe(true)
  })

  it('is false for an answer the page has no entry for', () => {
    expect(canStillUndo(entries, -1, 0, RETAIN)).toBe(false)
  })

  it('hides nothing on age or count until the server has said what it keeps', () => {
    expect(canStillUndo(entries, 0, 99 * 24 * HOUR, null)).toBe(true)
  })
})
