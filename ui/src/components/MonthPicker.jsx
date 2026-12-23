import { useEffect, useId, useRef, useState } from 'react'
import dayjs from 'dayjs'
import { ChevronDown, ChevronLeft, ChevronRight, Lock } from 'lucide-react'
import { useMonthStates } from '../contexts/MonthStatesContext.jsx'
import { monthName, monthTitle } from '../lib/months.js'
import { IconButton } from './ui'

const yearOf = month => Number(month.slice(0, 4))
const monthsOf = year => Array.from({ length: 12 }, (_, i) => `${year}-${String(i + 1).padStart(2, '0')}`)
const COLUMNS = 3

// "December", and "December 2025" once it is not this year's.
export const pickerTitle = month => (yearOf(month) === dayjs().year() ? monthName(month) : monthTitle(month))

// The month a page shows, as its title, and the way to another one: the name opens a year of
// months. Only months in the data can be chosen; a closed one carries a lock. The arrow keys
// move over the ones that can be chosen, Escape and a click outside close it.
export default function MonthPicker({ month, months, onPick }) {
  const { isClosed } = useMonthStates()
  const [open, setOpen] = useState(false)
  const [year, setYear] = useState(yearOf(month))
  const box = useRef(null)
  const button = useRef(null)
  const id = useId()
  const years = months.map(yearOf)
  const [first, last] = [Math.min(...years), Math.max(...years)]

  function show() {
    setYear(yearOf(month))
    setOpen(true)
  }

  function close() {
    setOpen(false)
    button.current?.focus({ preventScroll: true })
  }

  // The keyboard starts on the month shown.
  useEffect(() => {
    if (open) box.current?.querySelector('[aria-current]')?.focus({ preventScroll: true })
  }, [open])

  useEffect(() => {
    if (!open) return undefined
    const away = e => { if (!box.current?.contains(e.target)) setOpen(false) }
    document.addEventListener('mousedown', away)
    document.addEventListener('focusin', away)
    return () => {
      document.removeEventListener('mousedown', away)
      document.removeEventListener('focusin', away)
    }
  }, [open])

  function onKeyDown(e) {
    if (!open) return
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      close()
      return
    }
    const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -COLUMNS, ArrowDown: COLUMNS }[e.key]
    const cells = [...box.current.querySelectorAll('[data-month]')]
    const from = cells.indexOf(document.activeElement)
    if (!step || from < 0) return
    e.preventDefault()
    for (let i = from + step; cells[i]; i += step) {
      if (!cells[i].disabled) {
        cells[i].focus({ preventScroll: true })
        return
      }
    }
  }

  return (
    <span ref={box} onKeyDown={onKeyDown} className="relative inline-flex">
      <button
        ref={button}
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => (open ? close() : show())}
        className="-ml-2 inline-flex min-h-11 items-center gap-1.5 rounded-control px-2 transition-colors duration-base hover:bg-hover"
      >
        {pickerTitle(month)}
        <ChevronDown size={20} aria-hidden="true" className={`text-muted ${open ? 'rotate-180' : ''}`} />
      </button>
      {open && (
        <div
          id={id}
          role="dialog"
          aria-label="Choose a month"
          className="absolute -left-2 top-full z-dropdown mt-1 w-72 rounded-panel border border-border bg-surface p-3 text-base font-normal tracking-normal shadow-popover max-nav:left-0"
        >
          <div className="mb-2 flex items-center justify-between">
            <IconButton icon={ChevronLeft} label={`Show ${year - 1}`} disabled={year <= first} onClick={() => setYear(year - 1)} />
            <span aria-live="polite" className="font-medium text-ink">{year}</span>
            <IconButton icon={ChevronRight} label={`Show ${year + 1}`} disabled={year >= last} onClick={() => setYear(year + 1)} />
          </div>
          <div className="grid grid-cols-3 gap-1">
            {monthsOf(year).map(m => {
              const shown = m === month
              return (
                <button
                  key={m}
                  type="button"
                  data-month={m}
                  disabled={!months.includes(m)}
                  aria-current={shown ? 'true' : undefined}
                  aria-label={`${monthTitle(m)}${isClosed(m) ? ', closed' : ''}`}
                  onClick={() => { close(); if (!shown) onPick(m) }}
                  className={`inline-flex min-h-11 items-center justify-center gap-1.5 rounded-control transition-colors duration-base disabled:cursor-not-allowed disabled:text-faint disabled:opacity-50 ${
                    shown ? 'bg-accent font-semibold text-on-accent' : 'text-ink enabled:hover:bg-hover'
                  }`}
                >
                  {dayjs(`${m}-01`).format('MMM')}
                  {isClosed(m) && <Lock size={12} aria-hidden="true" />}
                </button>
              )
            })}
          </div>
        </div>
      )}
    </span>
  )
}

const STEP = 'enabled:bg-raised enabled:text-ink'

// One month back or on, over the months in the data. They stand on their own, not by the
// title, so they stay under the pointer while the name changes length.
export function MonthSteps({ month, months, onPick }) {
  const at = months.indexOf(month)
  const [before, after] = [months[at - 1], months[at + 1]]
  return (
    <span className="flex gap-2">
      <IconButton icon={ChevronLeft} label={before ? `Go to ${monthTitle(before)}` : 'No earlier month'} disabled={!before} className={STEP} onClick={() => onPick(before)} />
      <IconButton icon={ChevronRight} label={after ? `Go to ${monthTitle(after)}` : 'No later month'} disabled={!after} className={STEP} onClick={() => onPick(after)} />
    </span>
  )
}
