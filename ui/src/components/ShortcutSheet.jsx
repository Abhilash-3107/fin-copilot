import { useEffect, useState } from 'react'
import { shortcutScopes, OPEN_SHORTCUTS_EVENT, SHORTCUTS_KEY } from '../lib/shortcuts.js'
import { Dialog, Kbd } from './ui'

function isTyping(el) {
  if (!el) return false
  const tag = el.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable
}

// "?" lists every shortcut, by where it works. It never opens while typing, and
// the list comes from lib/shortcuts.js, the same one every shortcut is described in.
export default function ShortcutSheet() {
  const [open, setOpen] = useState(false)

  useEffect(() => {
    function onKey(e) {
      if (e.key !== SHORTCUTS_KEY || e.ctrlKey || e.metaKey || e.altKey || isTyping(e.target)) return
      e.preventDefault()
      setOpen(true)
    }
    const show = () => setOpen(true)
    window.addEventListener('keydown', onKey)
    window.addEventListener(OPEN_SHORTCUTS_EVENT, show)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener(OPEN_SHORTCUTS_EVENT, show)
    }
  }, [])

  return open ? <Sheet onClose={() => setOpen(false)} /> : null
}

function Sheet({ onClose }) {
  return (
    <Dialog open title="Keyboard shortcuts" onClose={onClose} size="lg">
      <div className="space-y-5">
        {shortcutScopes().map(({ scope, items }) => (
          <section key={scope} role="group" aria-label={scope}>
            <h3 className="mb-2 text-sm font-medium text-muted">{scope}</h3>
            <ul className="divide-y divide-rule rounded-panel border border-border bg-surface">
              {items.map(item => (
                <li key={item.label} className="flex items-center justify-between gap-4 px-3 py-2">
                  <span className="text-sm text-ink">{item.label}</span>
                  <span className="flex shrink-0 gap-1">
                    {item.keys.map(k => <Kbd key={k} always>{k}</Kbd>)}
                  </span>
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>
    </Dialog>
  )
}
