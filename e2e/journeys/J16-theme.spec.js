// J16 - Light and dark. The app follows the device until a theme is chosen in Settings.
// The choice applies at once, wins over the device, and is there before the page is drawn
// after a reload.
import { test, expect } from '../fixtures.js'
import { open, openSettingsView } from '../lib/ui.js'

const scheme = (page) => page.evaluate(() => getComputedStyle(document.documentElement).colorScheme)
const theme = (page, name) => page.getByRole('radiogroup', { name: 'Theme' }).getByRole('radio', { name })

test.describe('J16 light and dark', () => {
  test('follows the device, then the choice, and keeps it', async ({ page, app }) => {
    await app.loadDemo()
    await page.emulateMedia({ colorScheme: 'light' })
    await open(page, '/settings')
    await openSettingsView(page, 'Appearance')
    await expect(theme(page, /Same as this device/)).toBeChecked()
    expect(await scheme(page)).toBe('light')
    await page.emulateMedia({ colorScheme: 'dark' })
    await expect.poll(() => scheme(page), 'follows the device while open').toBe('dark')

    await theme(page, 'Light').check()
    expect(await scheme(page)).toBe('light')
    await page.reload()
    await expect(theme(page, 'Light')).toBeChecked()
    expect(await scheme(page)).toBe('light')

    await theme(page, /Same as this device/).check()
    expect(await scheme(page)).toBe('dark')
  })

  test('the stored choice is on the page before the app has loaded', async ({ page, app }) => {
    await page.addInitScript(() => localStorage.setItem('fc_theme', 'light'))
    await page.emulateMedia({ colorScheme: 'dark' })
    await page.route('**/assets/*.js', () => {}) // the app's own script never arrives
    await page.goto(`${app.url}/`, { waitUntil: 'commit' })
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.theme)).toBe('light')
  })
})
