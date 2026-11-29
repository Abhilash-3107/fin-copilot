import { createContext, forwardRef, useContext, useEffect, useId, useRef } from 'react'
import { Check, ChevronDown, Minus, Search, X } from 'lucide-react'
import IconButton from './IconButton.jsx'
import { cx } from './cx.js'

/**
 * Form controls and the Field that labels them.
 *
 *   <Field label="Account name" hint="Shown on your statements" error={error}>
 *     <Input value={name} onChange={...} />
 *   </Field>
 *
 * Field owns the label, the hint and the error, and wires them to the one control
 * inside it: the label names it, the hint and the error describe it, and an error
 * marks it aria-invalid. Props: label (required), hint, error (a string, shown
 * while set), required, hideLabel (keeps the label for a screen reader only).
 *
 * Input, Select, SearchInput, Checkbox and Switch also work alone: give them an
 * `aria-label` (or, for Checkbox and Switch, a visible `label`). Every one takes a
 * ref to its native element and passes other props through.
 *
 * Width: Input fills its container and takes `className` itself. Select and
 * SearchInput are wrapped (for the chevron and the icons), so their `className`
 * lands on the wrapper; set a width there, or on the parent.
 */
const FieldContext = createContext(null)

export function Field({ label, hint, error, required = false, hideLabel = false, className, children }) {
  const id = useId()
  const hintId = hint ? `${id}-hint` : undefined
  const errorId = error ? `${id}-error` : undefined
  const value = {
    id,
    describedBy: [hintId, errorId].filter(Boolean).join(' ') || undefined,
    invalid: Boolean(error),
    required,
  }
  return (
    <FieldContext.Provider value={value}>
      <div className={cx('grid gap-1.5', className)}>
        <label htmlFor={id} className={hideLabel ? 'sr-only' : 'text-sm font-medium text-ink'}>
          {label}
          {required && !hideLabel && <span aria-hidden="true" className="text-muted"> *</span>}
        </label>
        {children}
        {hint && <p id={hintId} className="text-xs text-muted">{hint}</p>}
        {error && <p id={errorId} className="text-xs text-negative">{error}</p>}
      </div>
    </FieldContext.Provider>
  )
}

// What a control takes from the Field around it, with its own props winning.
function useFieldProps(props) {
  const field = useContext(FieldContext)
  const describedBy = [props['aria-describedby'], field?.describedBy].filter(Boolean).join(' ') || undefined
  const invalid = field?.invalid || props['aria-invalid'] === true || props['aria-invalid'] === 'true'
  return {
    field,
    props: {
      ...props,
      id: props.id ?? field?.id,
      required: props.required ?? (field?.required || undefined),
      'aria-describedby': describedBy,
      'aria-invalid': invalid ? true : undefined,
    },
  }
}

const CONTROL =
  'block h-9 w-full rounded-control border border-control bg-surface px-3 text-sm text-ink ' +
  'aria-[invalid=true]:border-negative disabled:cursor-not-allowed disabled:bg-raised disabled:text-muted'

export const Input = forwardRef(function Input({ className, ...rest }, ref) {
  const { props } = useFieldProps(rest)
  return <input ref={ref} className={cx(CONTROL, className)} {...props} />
})

export const Select = forwardRef(function Select({ className, children, ...rest }, ref) {
  const { props } = useFieldProps(rest)
  return (
    <div className={cx('relative w-full', className)}>
      <select ref={ref} className={cx(CONTROL, 'appearance-none truncate pr-8')} {...props}>
        {children}
      </select>
      <ChevronDown size={16} aria-hidden="true" className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-muted" />
    </div>
  )
})

export const SearchInput = forwardRef(function SearchInput({ className, value, onClear, 'aria-label': ariaLabel, ...rest }, ref) {
  const { field, props } = useFieldProps({ value, ...rest })
  return (
    <div className={cx('relative w-full', className)}>
      <Search size={16} aria-hidden="true" className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted" />
      <input
        ref={ref}
        type="search"
        aria-label={ariaLabel ?? (field ? undefined : 'Search')}
        className={cx(CONTROL, 'pl-9 pr-9 [&::-webkit-search-cancel-button]:appearance-none')}
        {...props}
      />
      {onClear && value && (
        <span className="absolute right-1 top-1/2 -translate-y-1/2">
          <IconButton size="sm" icon={X} label="Clear search" onClick={onClear} />
        </span>
      )}
    </div>
  )
})

// A checkbox or switch is its own label: `label` is the visible text beside it.
// Without one, give it an aria-label.
function Toggle({ label, className, children }) {
  const Wrapper = label ? 'label' : 'span'
  return (
    <Wrapper className={cx('inline-flex items-center gap-2 text-sm text-ink', label && 'cursor-pointer', className)}>
      {children}
      {label && <span>{label}</span>}
    </Wrapper>
  )
}

export const Checkbox = forwardRef(function Checkbox({ label, indeterminate = false, className, ...rest }, forwarded) {
  const { props } = useFieldProps(rest)
  const own = useRef(null)
  const ref = node => {
    own.current = node
    if (typeof forwarded === 'function') forwarded(node)
    else if (forwarded) forwarded.current = node
  }
  useEffect(() => {
    if (own.current) own.current.indeterminate = indeterminate
  }, [indeterminate])
  return (
    <Toggle label={label} className={className}>
      <span className="relative inline-flex size-4 shrink-0">
        <input
          ref={ref}
          type="checkbox"
          className={
            'peer size-4 cursor-pointer appearance-none rounded-control border border-control bg-surface ' +
            'checked:border-primary checked:bg-primary indeterminate:border-primary indeterminate:bg-primary ' +
            'disabled:cursor-not-allowed disabled:opacity-60'
          }
          {...props}
        />
        <Check size={12} strokeWidth={3} aria-hidden="true" className="pointer-events-none absolute inset-0 m-auto text-on-primary opacity-0 peer-checked:opacity-100" />
        {/* Drawn over the tick, so a mixed select-all shows a dash whatever `checked` says. */}
        <span aria-hidden="true" className="pointer-events-none absolute inset-0 grid place-items-center rounded-control bg-primary text-on-primary opacity-0 peer-indeterminate:opacity-100">
          <Minus size={12} strokeWidth={3} />
        </span>
      </span>
    </Toggle>
  )
})

export const Switch = forwardRef(function Switch({ label, className, ...rest }, ref) {
  const { props } = useFieldProps(rest)
  return (
    <Toggle label={label} className={className}>
      <span className="relative inline-flex h-5 w-8 shrink-0">
        <input
          ref={ref}
          type="checkbox"
          role="switch"
          className="peer h-5 w-8 cursor-pointer appearance-none rounded-full bg-control transition-colors duration-base checked:bg-primary disabled:cursor-not-allowed disabled:opacity-60"
          {...props}
        />
        <span aria-hidden="true" className="pointer-events-none absolute left-0.5 top-0.5 size-4 rounded-full bg-surface transition-transform duration-base peer-checked:translate-x-3 peer-checked:bg-on-primary" />
      </span>
    </Toggle>
  )
})
