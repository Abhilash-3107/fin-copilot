// @vitest-environment node
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

// tokens.test.js holds the token layer to WCAG for the pairs a screen can draw. This
// holds the extra pairs the kit chose: a danger button, a pill on its raised fill, a
// toast, a selected table row. If a token is retuned, these fail before a screen does.
const css = fs.readFileSync(path.resolve(import.meta.dirname, '../../index.css'), 'utf8')

function block(source, opener) {
  const start = source.indexOf(opener)
  let depth = 0
  for (let i = source.indexOf('{', start); i < source.length; i++) {
    if (source[i] === '{') depth++
    if (source[i] === '}' && --depth === 0) return source.slice(source.indexOf('{', start) + 1, i)
  }
  throw new Error(`unclosed ${opener}`)
}
const variables = text => Object.fromEntries([...text.matchAll(/^\s*--([\w-]+):\s*([^;]+);/gm)].map(m => [m[1], m[2].trim()]))
const dark = variables(block(css, ':root {'))
const light = { ...dark, ...variables(block(block(css, '@media (prefers-color-scheme: light)'), ':root')) }

function luminance(hex) {
  const [r, g, b] = [1, 3, 5].map(i => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}
const ratio = (a, b) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (hi + 0.05) / (lo + 0.05)
}

const TEXT_PAIRS = [
  ['danger button', 'on-primary', 'negative'],
  ['neutral pill', 'muted', 'raised'],
  ['disabled button', 'muted', 'active'],
  ['hue pill', 'hue', 'raised'],
  ['positive pill', 'positive', 'raised'],
  ['warning pill', 'warning', 'raised'],
  ['negative pill', 'negative', 'raised'],
  ['dialog text', 'ink', 'raised'],
  ['dialog hint', 'muted', 'raised'],
  ['selected row', 'ink', 'active'],
  ['selected row figure', 'positive', 'active'],
  ['selected row negative figure', 'negative', 'active'],
  ['selected row warning', 'warning', 'active'],
  ['selected row hue', 'hue', 'active'],
  ['error text beside controls', 'negative', 'ground'],
]

describe.each([['dark', dark], ['light', light]])('kit contrast, %s', (_name, t) => {
  it.each(TEXT_PAIRS)('%s: %s on %s holds 4.5:1', (_what, fg, bg) => {
    expect(ratio(t[fg], t[bg])).toBeGreaterThanOrEqual(4.5)
  })

  // A disabled button is exempt from text contrast, but it must still be seen as a button
  // on the page, on a panel and in a dialog: bg-raised on the ground was invisible.
  it.each(['ground', 'surface', 'raised'])('a disabled button fill is visible on %s', bg => {
    expect(ratio(t.active, t[bg])).toBeGreaterThanOrEqual(1.1)
  })

  // The edge is what makes a disabled button read as a button where its fill is only 1.1:1 away.
  it.each(['ground', 'surface', 'raised'])('a disabled button border holds 1.5:1 on %s', bg => {
    expect(ratio(t['border-strong'], t[bg])).toBeGreaterThanOrEqual(1.5)
  })

  it('a switch track and a checkbox border hold 3:1 on the surface and on a dialog', () => {
    expect(ratio(t.control, t.surface)).toBeGreaterThanOrEqual(3)
    expect(ratio(t.control, t.raised)).toBeGreaterThanOrEqual(3)
  })
})
