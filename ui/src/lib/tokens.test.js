// @vitest-environment node
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const css = fs.readFileSync(path.resolve(import.meta.dirname, '../index.css'), 'utf8')

// The token layer lives in index.css as raw variables: dark on :root, light under
// prefers-color-scheme. This test reads both blocks and holds every pair a screen
// can draw to WCAG: 4.5:1 for text, 3:1 for control borders, the focus ring and
// chart marks (WCAG 1.4.3 and 1.4.11).

function block(source, opener) {
  const start = source.indexOf(opener)
  if (start < 0) throw new Error(`index.css has no ${opener}`)
  let depth = 0
  for (let i = source.indexOf('{', start); i < source.length; i++) {
    if (source[i] === '{') depth++
    if (source[i] === '}' && --depth === 0) return source.slice(source.indexOf('{', start) + 1, i)
  }
  throw new Error(`unclosed ${opener}`)
}

function variables(text) {
  return Object.fromEntries([...text.matchAll(/^\s*--([\w-]+):\s*([^;]+);/gm)].map(m => [m[1], m[2].trim()]))
}

const fonts = variables(block(css, '@theme {'))
const dark = { ...variables(block(css, ':root {')), 'font-sans': fonts['font-sans'], 'font-mono': fonts['font-mono'] }
const light = { ...dark, ...variables(block(block(css, '@media (prefers-color-scheme: light)'), ':root')) }
const themes = { dark, light }

function luminance(hex) {
  const [r, g, b] = [1, 3, 5].map(i => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

function ratio(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (hi + 0.05) / (lo + 0.05)
}

const COLOUR_TOKENS = [
  'ground', 'surface', 'raised', 'active', 'border', 'rule', 'control', 'ink', 'muted', 'faint',
  'primary', 'on-primary', 'hue', 'positive', 'negative', 'warning',
  'chart-1', 'chart-2', 'chart-muted', 'grid', 'axis',
]
const OTHER_TOKENS = [
  'font-sans', 'font-mono',
  'z-sticky', 'z-dropdown', 'z-drawer', 'z-modal', 'z-toast', 'z-tooltip',
  'duration-fast', 'duration-base', 'duration-slow',
  'shadow-popover', 'shadow-dialog', 'shadow-toast',
]

describe.each(Object.keys(themes))('%s tokens', name => {
  const t = themes[name]
  const hex = key => {
    expect(t[key], `--${key}`).toMatch(/^#[0-9a-f]{6}$/i)
    return t[key]
  }
  const onGrounds = ['ground', 'surface', 'raised']

  it('defines every colour token as a 6-digit hex', () => {
    for (const key of COLOUR_TOKENS) hex(key)
  })

  it.each(['ink', 'muted', 'faint', 'positive', 'negative', 'warning', 'hue', 'axis'])(
    'text colour %s reads at 4.5:1 on ground, surface and raised', key => {
      for (const ground of onGrounds) {
        expect(ratio(hex(key), hex(ground)), `${key} on ${ground}`).toBeGreaterThanOrEqual(4.5)
      }
    })

  it.each(['ink', 'muted'])('text colour %s reads at 4.5:1 on the selected row', key => {
    expect(ratio(hex(key), hex('active'))).toBeGreaterThanOrEqual(4.5)
  })

  it('the primary button label reads at 4.5:1 on the primary fill', () => {
    expect(ratio(hex('on-primary'), hex('primary'))).toBeGreaterThanOrEqual(4.5)
  })

  it('control borders and the focus ring hold 3:1 on the surfaces they sit on', () => {
    for (const ground of onGrounds) {
      expect(ratio(hex('control'), hex(ground)), `control on ${ground}`).toBeGreaterThanOrEqual(3)
      expect(ratio(hex('hue'), hex(ground)), `hue on ${ground}`).toBeGreaterThanOrEqual(3)
    }
  })

  it('chart marks hold 3:1 on the panel', () => {
    for (const key of ['chart-1', 'chart-2']) {
      expect(ratio(hex(key), hex('surface')), key).toBeGreaterThanOrEqual(3)
    }
  })

  it('keeps the two series apart', () => {
    expect(ratio(hex('chart-1'), hex('chart-2'))).toBeGreaterThanOrEqual(1.3)
  })

  it('panel edges and row dividers are quieter than controls', () => {
    expect(ratio(hex('control'), hex('surface'))).toBeGreaterThan(ratio(hex('border'), hex('surface')))
    expect(ratio(hex('border'), hex('surface'))).toBeGreaterThan(ratio(hex('rule'), hex('surface')))
  })

  it('defines the non-colour tokens', () => {
    for (const key of OTHER_TOKENS) expect(t[key], `--${key}`).toBeTruthy()
  })
})

describe('token layer wiring', () => {
  it('declares the theme in both modes', () => {
    expect(block(css, ':root {')).toMatch(/color-scheme:\s*dark/)
    expect(block(block(css, '@media (prefers-color-scheme: light)'), ':root')).toMatch(/color-scheme:\s*light/)
  })

  it('exposes every colour to Tailwind through @theme inline', () => {
    const exposed = variables(block(css, '@theme inline {'))
    for (const key of COLOUR_TOKENS) expect(exposed[`color-${key}`], `--color-${key}`).toBe(`var(--${key})`)
  })

  it('keeps the old theme names alive on the new variables', () => {
    const exposed = variables(block(css, '@theme inline {'))
    for (const old of ['bg', 'elevated', 'text-primary', 'text-secondary', 'accent']) {
      expect(exposed[`color-${old}`], `--color-${old}`).toMatch(/^var\(--[\w-]+\)$/)
    }
  })

  it('leaves no hex literal outside the two token blocks', () => {
    const stripped = css
      .replace(block(css, ':root {'), '')
      .replace(block(css, '@media (prefers-color-scheme: light)'), '')
    expect(stripped.match(/#[0-9a-fA-F]{3,8}\b/g) ?? []).toEqual([])
  })

  it('runs every animation only when motion is welcome', () => {
    const outside = css.replace(block(css, '@media (prefers-reduced-motion: no-preference)'), '')
    expect(outside).not.toMatch(/\banimation(-name)?:/)
    expect(css).toMatch(/@media \(prefers-reduced-motion: no-preference\)\s*\{[^]*animation:/)
  })

  it('sets the root size to 16px', () => {
    expect(css).not.toMatch(/font-size:\s*14px/)
  })
})
