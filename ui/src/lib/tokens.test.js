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
  'ground', 'surface', 'raised', 'active', 'border', 'rule', 'control', 'border-strong', 'ink', 'muted', 'faint',
  'hover', 'accent', 'on-accent', 'accent-faded', 'tint', 'positive', 'negative', 'warning',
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

  // The approved palette (design reset, prototype round 9).
  it('uses the approved palette', () => {
    const approved = name === 'dark'
      ? { ground: '#141414', surface: '#1b1b1b', raised: '#262626', active: '#262626', rule: '#2b2b2b', border: '#2b2b2b', ink: '#f3f3f1', muted: '#a6a6a2', accent: '#7ccf9f', 'on-accent': '#0b1f14', tint: '#19261f', 'accent-faded': '#3f6350' }
      : { ground: '#ffffff', surface: '#f7f7f5', raised: '#ebebe8', active: '#ebebe8', rule: '#e4e4e0', border: '#e4e4e0', ink: '#171717', muted: '#5c5c58', accent: '#1c6b45', 'on-accent': '#ffffff', tint: '#e8f4ed', 'accent-faded': '#9cc8b0' }
    for (const [key, value] of Object.entries(approved)) expect(t[key], `--${key}`).toBe(value)
  })

  it('defines every colour token as a 6-digit hex', () => {
    for (const key of COLOUR_TOKENS) hex(key)
  })

  it.each(['ink', 'muted', 'faint', 'positive', 'negative', 'warning', 'accent', 'axis'])(
    'text colour %s reads at 4.5:1 on ground, surface and raised', key => {
      for (const ground of onGrounds) {
        expect(ratio(hex(key), hex(ground)), `${key} on ${ground}`).toBeGreaterThanOrEqual(4.5)
      }
    })

  it.each(['ink', 'muted', 'faint'])('text colour %s reads at 4.5:1 on the selected row and a hovered button', key => {
    expect(ratio(hex(key), hex('active'))).toBeGreaterThanOrEqual(4.5)
    expect(ratio(hex(key), hex('hover'))).toBeGreaterThanOrEqual(4.5)
  })

  it.each(['ink', 'muted', 'accent'])('text colour %s reads at 4.5:1 on the tint', key => {
    expect(ratio(hex(key), hex('tint'))).toBeGreaterThanOrEqual(4.5)
  })

  // A selected item is `active`, one under the pointer is `hover`: each shows on the page
  // and on a panel, and the two are not each other.
  it.each(['ground', 'surface'])('hover and selected are both seen on %s, and differ', ground => {
    for (const key of ['hover', 'active']) expect(ratio(hex(key), hex(ground)), `${key} on ${ground}`).toBeGreaterThanOrEqual(1.1)
    expect(ratio(hex('hover'), hex('active'))).toBeGreaterThanOrEqual(1.09)
  })

  it.each(['positive', 'negative', 'warning', 'accent'])('a %s figure reads at 4.5:1 on a hovered row', key => {
    expect(ratio(hex(key), hex('hover'))).toBeGreaterThanOrEqual(4.5)
  })

  it('the filled button label reads at 4.5:1 on the accent', () => {
    expect(ratio(hex('on-accent'), hex('accent'))).toBeGreaterThanOrEqual(4.5)
  })

  it('control borders and the focus ring hold 3:1 on the surfaces they sit on', () => {
    for (const ground of onGrounds) {
      expect(ratio(hex('control'), hex(ground)), `control on ${ground}`).toBeGreaterThanOrEqual(3)
    }
    // The focus ring also lands on the selected row.
    for (const ground of [...onGrounds, 'active']) {
      expect(ratio(hex('accent'), hex(ground)), `focus ring (accent) on ${ground}`).toBeGreaterThanOrEqual(3)
    }
  })

  it('draws the series in the accent, muted and the faded accent', () => {
    expect(t['chart-1']).toBe(t.accent)
    expect(t['chart-muted']).toBe(t['accent-faded'])
  })

  it('chart marks hold 3:1 on the panel', () => {
    for (const key of ['chart-1', 'chart-2']) {
      expect(ratio(hex(key), hex('surface')), key).toBeGreaterThanOrEqual(3)
    }
  })

  // The faded accent is the dimmed part of a bar or the months not picked. It is below 3:1
  // on purpose, so it is only used where the figure it stands for is also written.
  it('the faded mark is quieter than the accent and still seen', () => {
    expect(ratio(hex('chart-muted'), hex('surface'))).toBeGreaterThanOrEqual(1.5)
    expect(ratio(hex('chart-muted'), hex('surface'))).toBeLessThan(ratio(hex('chart-1'), hex('surface')))
  })

  it('keeps the two series apart', () => {
    expect(ratio(hex('chart-1'), hex('chart-2'))).toBeGreaterThanOrEqual(1.3)
  })

  it('panel edges and row dividers are quieter than controls', () => {
    expect(ratio(hex('control'), hex('surface'))).toBeGreaterThan(ratio(hex('border'), hex('surface')))
    expect(ratio(hex('border'), hex('surface'))).toBeGreaterThanOrEqual(ratio(hex('rule'), hex('surface')))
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

  it('has dropped the names this file used before the token layer', () => {
    const exposed = variables(block(css, '@theme inline {'))
    for (const old of ['bg', 'elevated', 'text-primary', 'text-secondary', 'primary', 'on-primary', 'hue']) {
      expect(exposed, `--color-${old}`).not.toHaveProperty(`color-${old}`)
    }
  })

  it('leaves no colour literal outside the two token blocks', () => {
    const stripped = css
      .replace(block(css, ':root {'), '')
      .replace(block(css, '@media (prefers-color-scheme: light)'), '')
    expect(stripped.match(/#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})\b|\b(?:rgba?|hsla?)\(/g) ?? []).toEqual([])
  })

  it('uses Instrument Sans, self-hosted', () => {
    expect(fonts['font-sans']).toMatch(/^"FC Currency Signs", "Instrument Sans Variable"/)
    const main = fs.readFileSync(path.resolve(import.meta.dirname, '../main.jsx'), 'utf8')
    expect(main).toContain("import '@fontsource-variable/instrument-sans'")
    expect(css + main).not.toMatch(/@fontsource[\w-]*\/geist|fonts\.googleapis/i)
  })

  // Instrument Sans has no rupee or won: without a face of our own the system supplies one.
  it('ships its own currency signs, and only signs, ahead of the text face', () => {
    const faces = [...css.matchAll(/@font-face\s*\{[^}]*\}/g)].map(m => m[0]).filter(f => f.includes('FC Currency Signs'))
    const covered = new Set()
    for (const face of faces) {
      const file = face.match(/url\("\/(fonts\/[\w-]+\.woff2)"\)/)[1]
      expect(fs.existsSync(path.resolve(import.meta.dirname, '../../public', file)), file).toBe(true)
      for (const [, from, to] of face.match(/unicode-range:([^;]+);/)[1].matchAll(/U\+([0-9A-F]+)(?:-([0-9A-F]+))?/g)) {
        for (let c = parseInt(from, 16); c <= parseInt(to ?? from, 16); c++) covered.add(c)
      }
    }
    expect([...covered].every(c => c >= 0x20a0 && c <= 0x20c0), 'nothing but currency signs').toBe(true)
    for (const sign of '₹€₩') expect(covered.has(sign.codePointAt(0)), sign).toBe(true)
  })

  it('hovers in the hover token, never the fill of a selected item or a secondary button', () => {
    const src = path.resolve(import.meta.dirname, '..')
    const offenders = fs.readdirSync(src, { recursive: true })
      .filter(f => /\.jsx?$/.test(f) && !/\.test\./.test(f))
      .flatMap(f => (fs.readFileSync(path.join(src, f), 'utf8').match(/(hover|focus):bg-(raised|active)/g) ?? []).map(m => `${f}: ${m}`))
    expect(offenders).toEqual([])
  })

  // A pill's fill is the selected fill, so on a selected row raised becomes the ground.
  it('keeps a pill or a cell visible on a selected row', () => {
    const rule = block(css, ":is([aria-current='true'], [aria-selected='true'])")
    expect(rule).toMatch(/--raised:\s*var\(--ground\)/)
  })

  it('rounds panels at 12px and controls at 8px', () => {
    expect(fonts['radius-panel']).toBe('12px')
    expect(fonts['radius-control']).toBe('8px')
  })

  it('draws one focus ring in the accent, 2px off the control', () => {
    const ring = block(css, ':focus-visible')
    expect(ring).toMatch(/outline:\s*2px solid var\(--accent\)/)
    expect(ring).toMatch(/outline-offset:\s*2px/)
  })

  // Tailwind's reset draws a placeholder as the text colour at half strength, which
  // fails 4.5:1. Say the colour outright so the contrast test above covers it.
  it('draws placeholder text in the muted token, at full strength', () => {
    const rule = block(css, '::placeholder')
    expect(rule).toMatch(/color:\s*var\(--muted\)/)
    expect(rule).toMatch(/opacity:\s*1/)
  })

  it('stops the Tailwind spinner and pulse when motion is not welcome', () => {
    const reduce = block(css, '@media (prefers-reduced-motion: reduce)')
    expect(reduce).toMatch(/\.animate-spin/)
    expect(reduce).toMatch(/\.animate-pulse/)
    expect(reduce).toMatch(/animation:\s*none/)
  })

  it('runs every animation only when motion is welcome', () => {
    const outside = css
      .replace(block(css, '@media (prefers-reduced-motion: no-preference)'), '')
      .replace(block(css, '@media (prefers-reduced-motion: reduce)'), '') // only ever says `animation: none`
    expect(outside).not.toMatch(/\banimation(-name)?:/)
    expect(css).toMatch(/@media \(prefers-reduced-motion: no-preference\)\s*\{[^]*animation:/)
  })

  it('sets the root size to 16px', () => {
    expect(css).not.toMatch(/font-size:\s*14px/)
  })
})
