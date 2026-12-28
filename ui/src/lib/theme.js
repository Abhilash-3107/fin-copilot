import { useSyncExternalStore } from 'react'
import { readStored, writeStored } from './storage.js'

// Light, dark, or whatever this device uses. The choice is kept in this browser, like
// hidden amounts. What is drawn is `data-theme` on the root element, always 'light' or
// 'dark', which index.css reads: so CSS holds one light palette, and a chart has one thing
// to watch. A script in index.html sets it before the first paint, with the same rules.
export const THEME_KEY = 'fc_theme'
const CHOICES = ['system', 'light', 'dark']
const LIGHT_QUERY = '(prefers-color-scheme: light)'

const listeners = new Set()
const read = () => {
  const stored = readStored(THEME_KEY)
  return CHOICES.includes(stored) ? stored : 'system'
}
// Held here too, so a choice still works where storage is blocked.
let choice = read()

// A device that states no preference gets dark.
function draw() {
  const system = window.matchMedia?.(LIGHT_QUERY).matches ? 'light' : 'dark'
  const theme = choice === 'system' ? system : choice
  const root = document.documentElement
  root.dataset.theme = theme
  // The browser's own bar takes the colour of the page.
  const ground = getComputedStyle(root).getPropertyValue('--ground').trim()
  if (ground) document.querySelector('meta[name="theme-color"]')?.setAttribute('content', ground)
}

function set(next) {
  choice = next
  draw()
  listeners.forEach(tell => tell())
}

export function chooseTheme(next) {
  writeStored(THEME_KEY, next === 'system' ? null : next)
  set(next)
}

/** Draws the theme and follows the device and the app's other tabs. Returns a stop. */
export function startTheme() {
  const system = window.matchMedia?.(LIGHT_QUERY)
  // key is null when all of storage was cleared.
  const onStorage = event => { if (event.key === THEME_KEY || event.key === null) set(read()) }
  set(read())
  system?.addEventListener('change', draw)
  window.addEventListener('storage', onStorage)
  return () => {
    system?.removeEventListener('change', draw)
    window.removeEventListener('storage', onStorage)
  }
}

function subscribe(tell) {
  listeners.add(tell)
  return () => listeners.delete(tell)
}

export function useThemeChoice() {
  return useSyncExternalStore(subscribe, () => choice)
}
