import dayjs from 'dayjs'
import { categoryLabel } from '../month/parts.jsx'
import { monthName, monthTitle } from '../../lib/months.js'

export { categoryLabel }

// "October", or "October 2025" when the year is not the one the page is mostly about.
export function monthWords(month, latest) {
  return !latest || month.slice(0, 4) === latest.slice(0, 4) ? monthName(month) : monthTitle(month)
}

// Whether a month is still running (or yet to come), by the person's own clock.
export const stillRunning = month => month >= dayjs().format('YYYY-MM')

// A month's figure: all it spent, or one category's part of it.
export function monthValue(month, category) {
  if (!category) return month.money_out
  return month.rows.find(r => r.key === category)?.total ?? 0
}

// Gridline steps of 1, 2, 2.5 or 5 times a power of ten, at most four of them, with room
// above the tallest column for its figure.
export function axisTicks(max) {
  if (!(max > 0)) return [0]
  const room = max * 1.08
  const power = 10 ** Math.floor(Math.log10(room / 4))
  const step = [1, 2, 2.5, 5, 10].map(s => s * power).find(s => room / s <= 4)
  return Array.from({ length: Math.ceil(room / step) + 1 }, (_, i) => i * step)
}
