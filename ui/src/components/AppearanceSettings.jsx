import { chooseTheme, useThemeChoice } from '../lib/theme.js'
import { Card } from './ui'

const THEMES = [
  { value: 'system', label: 'Same as this device', hint: 'Changes when your device or browser does.' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
]

// Settings › Appearance: applied as it is chosen, and kept in this browser.
export default function AppearanceSettings() {
  const choice = useThemeChoice()
  return (
    <Card>
      <h2 id="theme-title" className="mb-1 text-base font-medium text-ink">Theme</h2>
      <p className="mb-1 max-w-xl text-sm text-muted">Kept in this browser only.</p>
      <div role="radiogroup" aria-labelledby="theme-title">
        {THEMES.map(theme => (
          <label
            key={theme.value}
            className="flex cursor-pointer items-start gap-3 border-b border-rule py-3 last:border-b-0 last:pb-0 has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-accent pointer-coarse:min-h-11"
          >
            <input
              type="radio"
              name="theme"
              checked={choice === theme.value}
              onChange={() => chooseTheme(theme.value)}
              className="mt-1 size-4 shrink-0 accent-accent"
            />
            <div>
              <div className="text-base text-ink">{theme.label}</div>
              {theme.hint && <div className="mt-0.5 text-sm text-muted">{theme.hint}</div>}
            </div>
          </label>
        ))}
      </div>
    </Card>
  )
}
