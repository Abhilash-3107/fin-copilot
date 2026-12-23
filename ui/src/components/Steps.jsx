import { cx } from './ui/cx.js'

const STEPS = ['Add statement', 'Categorise', 'Check']

// Where the person is in bringing a statement in. `at` is the step now (0 to 2) and
// `notes` says a few words under each.
export default function Steps({ at, notes = [] }) {
  return (
    <ol aria-label="Steps" className="flex gap-3 max-nav:gap-2">
      {STEPS.map((label, i) => (
        <li
          key={label}
          aria-current={i === at ? 'step' : undefined}
          className={cx(
            'min-w-0 flex-1 border-t-[3px] pt-2.5 max-nav:pt-1.5',
            i <= at ? 'border-accent' : 'border-rule',
            i === at ? 'font-semibold text-ink' : 'text-muted',
            'max-nav:text-sm',
          )}
        >
          {label}
          {i < at && <span className="sr-only"> (done)</span>}
          {notes[i] && <span className="block text-sm font-normal text-muted max-nav:hidden">{notes[i]}</span>}
        </li>
      ))}
    </ol>
  )
}
