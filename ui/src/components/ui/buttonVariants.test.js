import { describe, it, expect } from 'vitest'
import { VARIANT } from './Button.jsx'

// An unknown variant draws no fill and no border colour, so the button comes out as the
// loudest thing around it. Every variant written on a Button, in either branch of a
// condition, has to be one the kit has.
const sources = import.meta.glob(['../../**/*.jsx', '!../../**/*.test.jsx'], { query: '?raw', import: 'default', eager: true })

function variantsIn(source) {
  const found = []
  for (const [, tag] of source.matchAll(/<Button\b((?:[^>]|=>)*)>/g)) {
    const written = tag.match(/\bvariant=("[^"]*"|\{[^}]*\})/)?.[1]
    if (written) found.push(...[...written.matchAll(/["']([\w-]+)["']/g)].map(m => m[1]))
  }
  return found
}

describe('Button variants', () => {
  it('reads both branches of a condition', () => {
    expect(variantsIn('<Button variant={dirty ? \'primary\' : \'default\'} onClick={() => save()}>')).toEqual(['primary', 'default'])
  })

  it('are all ones the kit has', () => {
    const unknown = Object.entries(sources).flatMap(([file, source]) =>
      variantsIn(source).filter(v => !(v in VARIANT)).map(v => `${file}: ${v}`))
    expect(Object.keys(sources).length).toBeGreaterThan(20)
    expect(unknown).toEqual([])
  })
})
