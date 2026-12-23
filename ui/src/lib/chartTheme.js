import { useEffect, useState } from 'react'

// Chart.js draws on a canvas, which cannot read CSS variables. This file reads the
// token layer (src/index.css) off the root element and builds Chart.js options and
// dataset styles from it, so a chart carries no palette of its own and follows the
// theme. House rules: one accent, straight lines, 3 to 5 gridlines, no legend for one
// series, no animation for a person who asked for less motion.

const SCHEME_QUERY = '(prefers-color-scheme: light)'
const MOTION_QUERY = '(prefers-reduced-motion: reduce)'

// A token that is not defined stays undefined, so Chart.js uses its own default
// rather than a second palette kept here.
function token(style, name) {
  return style.getPropertyValue(name).trim() || undefined
}

export function readTokens(el = document.documentElement) {
  const style = getComputedStyle(el)
  return {
    ink: token(style, '--ink'),
    muted: token(style, '--muted'),
    surface: token(style, '--surface'),
    raised: token(style, '--raised'),
    border: token(style, '--border'),
    grid: token(style, '--grid'),
    axis: token(style, '--axis'),
    chart1: token(style, '--chart-1'),
    chart2: token(style, '--chart-2'),
    chartMuted: token(style, '--chart-muted'),
    fontFamily: token(style, '--font-sans'),
  }
}

export function prefersReducedMotion() {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia(MOTION_QUERY).matches
    : false
}

const isPlain = v => v !== null && typeof v === 'object' && !Array.isArray(v)

// Overrides win; objects merge, everything else (arrays, functions) is replaced.
function merge(base, extra) {
  if (!isPlain(extra)) return base
  const out = { ...base }
  for (const [key, value] of Object.entries(extra)) {
    out[key] = isPlain(value) && isPlain(base[key]) ? merge(base[key], value) : value
  }
  return out
}

/** Chart.js options for a line chart, from the tokens. `overrides` is merged on top. */
export function lineOptions({ tokens, reducedMotion = false, series = 1, overrides } = {}) {
  const font = { family: tokens.fontFamily, size: 12 }
  const options = {
    responsive: true,
    maintainAspectRatio: false,
    animation: reducedMotion ? false : { duration: 200 },
    font,
    interaction: { mode: 'index', intersect: false },
    plugins: {
      legend: { display: series > 1, labels: { color: tokens.ink, font } },
      tooltip: {
        backgroundColor: tokens.raised,
        borderColor: tokens.border,
        borderWidth: 1,
        titleColor: tokens.ink,
        bodyColor: tokens.muted,
        titleFont: font,
        bodyFont: font,
        cornerRadius: 6,
        padding: 10,
        displayColors: series > 1,
      },
    },
    scales: {
      x: {
        grid: { display: false },
        border: { display: false },
        ticks: { color: tokens.axis, font, maxTicksLimit: 6 },
      },
      y: {
        grid: { display: true, color: tokens.grid },
        border: { display: false },
        ticks: { color: tokens.axis, font, maxTicksLimit: 5 },
      },
    },
  }
  return merge(options, overrides)
}

/** Style for the nth line: the accent first, the neutral second, `muted` for a dimmed series. */
export function lineDataset(tokens, index = 0, { muted = false } = {}) {
  const colour = muted ? tokens.chartMuted : [tokens.chart1, tokens.chart2][index] ?? tokens.chart2
  return {
    borderColor: colour,
    backgroundColor: colour,
    borderWidth: 2,
    tension: 0,
    pointRadius: 0,
    pointHitRadius: 12,
    fill: false,
  }
}

function readTheme() {
  return { tokens: readTokens(), reducedMotion: prefersReducedMotion() }
}

/**
 * The tokens and the motion preference, read again when the system theme or the
 * motion setting changes, so a chart re-colours without a reload, and once more when
 * the web fonts have loaded (the font stack is read at first render, and the font may
 * still be on its way then). Chart.js draws on a canvas, so it needs the new read.
 */
export function useChartTheme() {
  const [theme, setTheme] = useState(readTheme)
  useEffect(() => {
    let live = true
    const update = () => { if (live) setTheme(readTheme()) }
    // document.fonts is missing in jsdom and in old browsers: nothing to wait for there.
    document.fonts?.ready?.then(update)
    if (typeof window.matchMedia !== 'function') return () => { live = false }
    const queries = [window.matchMedia(SCHEME_QUERY), window.matchMedia(MOTION_QUERY)]
    queries.forEach(q => q.addEventListener('change', update))
    return () => {
      live = false
      queries.forEach(q => q.removeEventListener('change', update))
    }
  }, [])
  return theme
}
