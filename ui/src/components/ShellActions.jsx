import { usePrivacy } from '../contexts/PrivacyContext.jsx'
import { modKeyLabel, openPalette, openShortcuts } from '../lib/shortcuts.js'
import { Kbd } from './ui'

// Search, Hide amounts and Keyboard shortcuts: the foot of the menu, and rows of the More
// sheet on a narrow window. `className` is the look of one row. `onReplace` is given what
// opens another dialog, for a caller that has to get out of its way first.
export default function ShellActions({ className, onReplace = open => open() }) {
  const { hidden, toggle } = usePrivacy()
  const mod = modKeyLabel()
  return (
    <>
      <button type="button" onClick={() => onReplace(openPalette)} aria-label="Search" className={className}>
        Search
        <span className="ml-auto"><Kbd>{mod === 'Ctrl' ? 'Ctrl K' : '⌘K'}</Kbd></span>
      </button>
      <button type="button" onClick={toggle} aria-pressed={hidden} title="Shift+P" className={className}>
        {hidden ? 'Show amounts' : 'Hide amounts'}
      </button>
      <button type="button" onClick={() => onReplace(openShortcuts)} className={className}>
        Keyboard shortcuts
      </button>
    </>
  )
}
