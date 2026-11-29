import { cx } from './cx.js'

/**
 * A key a person can press, drawn as a key: <Kbd>Esc</Kbd>, <Kbd>Shift</Kbd> <Kbd>P</Kbd>.
 * It is hidden on a touch screen, where there is no keyboard; `always` keeps it
 * (for the shortcut sheet, which a person opened on purpose).
 */
export default function Kbd({ always = false, className, children }) {
  return (
    <kbd
      className={cx(
        'inline-block min-w-5 rounded-control border border-b-2 border-control bg-surface px-1 text-center font-sans text-xs font-medium leading-4 text-muted',
        !always && 'pointer-coarse:hidden',
        className,
      )}
    >
      {children}
    </kbd>
  )
}
