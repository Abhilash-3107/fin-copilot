import { describe, it, expect } from 'vitest'
import { tileDelta } from './tileDelta.js'

describe('tileDelta', () => {
  it('is the tile minus the previous month over the same accounts and days', () => {
    expect(tileDelta({ money_out: 1000, prev: { money_out: 900 } }, 'money_out')).toBe(100)
  })
  it('is null with no comparison', () => {
    expect(tileDelta({ money_out: 6000, prev: null }, 'money_out')).toBeNull()
  })
})
