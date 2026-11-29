import { useState } from 'react'
import { Check, X } from 'lucide-react'
import { IconButton, Input } from './ui'

// An Enter that is this field's alone. Whatever the Enter does moves focus (the
// dialog hands it back to its opener), and the browser would then press the
// button that has it: so the default action is always cancelled. A held key
// and one that only confirms an input method's composition do nothing.
export function isFieldEnter(e) {
  if (e.key !== 'Enter') return false
  e.preventDefault()
  return !e.repeat && !e.nativeEvent.isComposing
}

// Naming an account, in place: Enter saves, Escape cancels. A blank name goes
// back to the bank and last digits. The two buttons are 8px apart, so on a touch
// screen their 44px areas do not overlap.
export default function NameField({ initial, onSave, onCancel, autoFocus = true }) {
  const [value, setValue] = useState(initial)
  return (
    <div className="flex items-center gap-2">
      <div className="w-52 min-w-0">
        <Input
          autoFocus={autoFocus}
          aria-label="Name this account"
          placeholder="For example, Kotak savings"
          value={value}
          maxLength={60}
          onChange={e => setValue(e.target.value)}
          onKeyDown={e => {
            if (isFieldEnter(e)) onSave(value)
            if (e.key === 'Escape') { e.stopPropagation(); onCancel() }
          }}
        />
      </div>
      <IconButton size="sm" icon={Check} label="Save name" onClick={() => onSave(value)} />
      <IconButton size="sm" icon={X} label="Cancel naming" onClick={onCancel} />
    </div>
  )
}
