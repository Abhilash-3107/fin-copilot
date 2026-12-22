import { describe, it, expect } from 'vitest'
import { MENU, BAR, MORE, currentIn } from './navigation.js'

const labels = list => list.map(i => i.label)

describe('the menu', () => {
  it('is in the decided order, at the real addresses', () => {
    expect(MENU.map(i => [i.label, i.to])).toEqual([
      ['This month', '/month'],
      ['Transactions', '/transactions'],
      ['Statements', '/statements'],
      ['Money Map', '/money-map'],
      ['People', '/people'],
      ['Settings', '/settings'],
    ])
  })

  it('has four places in the bottom bar, and More holds the rest', () => {
    expect(labels(BAR)).toEqual(['This month', 'Transactions', 'Money Map', 'More'])
    expect(labels(MORE)).toEqual(['Statements', 'People', 'Settings'])
  })

  it('holds This month current on Check, which is not in the menu', () => {
    const month = MENU[0]
    expect(currentIn(month, '/month')).toBe('page')
    expect(currentIn(month, '/month/2026-10/summary')).toBe('page')
    expect(currentIn(month, '/check')).toBe('true')
    expect(currentIn(month, '/transactions')).toBeUndefined()
    expect(currentIn(month, '/monthly')).toBeUndefined()
  })

  it('holds More current on the screens it leads to', () => {
    const more = BAR.at(-1)
    // A sheet, not a screen: it has no address of its own.
    expect(more.to).toBeUndefined()
    for (const path of ['/statements', '/people/groups', '/settings/rules']) expect(currentIn(more, path)).toBe('true')
    expect(currentIn(more, '/money-map')).toBeUndefined()
  })
})
