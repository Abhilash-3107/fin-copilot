import { describe, it, expect, afterEach, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { THEME_KEY, chooseTheme, startTheme } from './theme.js'

const drawn = () => document.documentElement.dataset.theme
let stop = () => {}

function device(light) {
  const listeners = new Set()
  const query = { matches: light, addEventListener: (_, f) => listeners.add(f), removeEventListener: (_, f) => listeners.delete(f) }
  window.matchMedia = () => query
  return next => { query.matches = next; listeners.forEach(f => f()) }
}

afterEach(() => {
  stop()
  stop = () => {}
  vi.unstubAllGlobals()
  chooseTheme('system')
  delete window.matchMedia
  delete document.documentElement.dataset.theme
})

describe('theme', () => {
  it('follows the device until something is chosen', () => {
    const change = device(true)
    stop = startTheme()
    expect(drawn()).toBe('light')
    change(false)
    expect(drawn()).toBe('dark')
  })

  it('keeps a choice whatever the device does, and follows it again on system', () => {
    const change = device(true)
    stop = startTheme()
    chooseTheme('dark')
    expect([drawn(), localStorage.getItem(THEME_KEY)]).toEqual(['dark', 'dark'])
    change(false)
    change(true)
    expect(drawn()).toBe('dark')
    chooseTheme('system')
    expect([drawn(), localStorage.getItem(THEME_KEY)]).toEqual(['light', null])
  })

  it('takes a choice made in another tab', () => {
    device(true)
    stop = startTheme()
    localStorage.setItem(THEME_KEY, 'dark')
    window.dispatchEvent(new StorageEvent('storage', { key: THEME_KEY }))
    expect(drawn()).toBe('dark')
  })

  it('treats a value it does not know as the device', () => {
    device(true)
    localStorage.setItem(THEME_KEY, 'sepia')
    stop = startTheme()
    expect(drawn()).toBe('light')
  })

  it('still changes where storage is blocked', () => {
    const boom = () => { throw new DOMException('blocked', 'SecurityError') }
    vi.stubGlobal('localStorage', { getItem: boom, setItem: boom, removeItem: boom })
    device(true)
    stop = startTheme()
    chooseTheme('dark')
    expect(drawn()).toBe('dark')
  })

  // The page is drawn before this module runs, so index.html sets the theme by itself.
  describe('the script in index.html', () => {
    const html = fs.readFileSync(path.resolve(import.meta.dirname, '../../index.html'), 'utf8')
    const first = html.match(/<script>([^]*?)<\/script>/)[1]

    it.each([
      [null, true, 'light'], [null, false, 'dark'], ['light', false, 'light'], ['dark', true, 'dark'], ['sepia', true, 'light'],
    ])('with %s stored and a light device %s draws %s, as the module does', (stored, light, theme) => {
      device(light)
      if (stored) localStorage.setItem(THEME_KEY, stored)
      new Function(first)()
      expect(drawn()).toBe(theme)
      stop = startTheme()
      expect(drawn()).toBe(theme)
    })
  })
})
