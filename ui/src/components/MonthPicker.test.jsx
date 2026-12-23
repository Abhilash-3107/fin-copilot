import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, within } from '@testing-library/react'

vi.mock('../contexts/MonthStatesContext.jsx', () => ({ useMonthStates: () => ({ isClosed: m => m === '2026-09' }) }))
import MonthPicker, { MonthSteps } from './MonthPicker.jsx'

const MONTHS = ['2025-12', '2026-08', '2026-09', '2026-11']
const onPick = vi.fn()
const show = (month = '2026-11') => {
  render(<MonthPicker month={month} months={MONTHS} onPick={onPick} />)
  fireEvent.click(screen.getByRole('button', { expanded: false }))
  return screen.getByRole('dialog', { name: 'Choose a month' })
}
const cell = name => screen.getByRole('button', { name })

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-15T10:00:00') })
  onPick.mockClear()
})
afterEach(() => vi.useRealTimers())

describe('MonthPicker', () => {
  it('is the name of the month, with its year once that is not this one', () => {
    const { rerender } = render(<MonthPicker month="2026-11" months={MONTHS} onPick={onPick} />)
    expect(screen.getByRole('button')).toHaveAccessibleName('November')
    rerender(<MonthPicker month="2025-12" months={MONTHS} onPick={onPick} />)
    expect(screen.getByRole('button')).toHaveAccessibleName('December 2025')
  })

  it('opens on the year and the month shown, offers only months with data, and marks a closed one', () => {
    const dialog = show()
    expect(within(dialog).getByText('2026')).toBeInTheDocument()
    expect(cell('November 2026')).toHaveFocus()
    expect(cell('November 2026')).toHaveAttribute('aria-current', 'true')
    expect(cell('October 2026')).toBeDisabled()
    expect(cell('September 2026, closed')).toBeEnabled()
  })

  it('picks a month of another year, closes, and gives the keyboard back to the title', () => {
    show()
    expect(cell('Show 2027')).toBeDisabled()
    fireEvent.click(cell('Show 2025'))
    expect(cell('Show 2024')).toBeDisabled()
    fireEvent.click(cell('December 2025'))
    expect(onPick.mock.calls).toEqual([['2025-12']])
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(cell('November')).toHaveFocus()
  })

  it('moves by arrow key over the months that can be chosen', () => {
    show()
    fireEvent.keyDown(cell('November 2026'), { key: 'ArrowLeft' })
    expect(cell('September 2026, closed')).toHaveFocus()
    fireEvent.keyDown(cell('September 2026, closed'), { key: 'ArrowRight' })
    expect(cell('November 2026')).toHaveFocus()
    fireEvent.keyDown(cell('November 2026'), { key: 'ArrowUp' })
    expect(cell('August 2026')).toHaveFocus()
    fireEvent.keyDown(cell('August 2026'), { key: 'ArrowLeft' })
    expect(cell('August 2026')).toHaveFocus()
  })

  it('closes on Escape and on a click outside, and picks nothing', () => {
    show()
    fireEvent.keyDown(cell('November 2026'), { key: 'Escape' })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(cell('November')).toHaveFocus()
    fireEvent.click(cell('November'))
    fireEvent.mouseDown(document.body)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(onPick).not.toHaveBeenCalled()
  })
})

describe('MonthSteps', () => {
  it('goes to the next month with data either way, and stops at the ends', () => {
    const { rerender } = render(<MonthSteps month="2026-09" months={MONTHS} onPick={onPick} />)
    fireEvent.click(cell('Go to November 2026'))
    fireEvent.click(cell('Go to August 2026'))
    expect(onPick.mock.calls).toEqual([['2026-11'], ['2026-08']])
    rerender(<MonthSteps month="2026-11" months={MONTHS} onPick={onPick} />)
    expect(cell('No later month')).toBeDisabled()
    rerender(<MonthSteps month="2025-12" months={MONTHS} onPick={onPick} />)
    expect(cell('No earlier month')).toBeDisabled()
  })
})
