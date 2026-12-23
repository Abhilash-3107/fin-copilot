import dayjs from 'dayjs'
import { categoryLabel } from '../month/parts.jsx'
import { monthName, monthTitle } from '../../lib/months.js'
import { joinWords } from '../../lib/plural.js'

export { categoryLabel }

// A month's refunds line, named where there are no category rows above it to speak of.
export const rowLabel = row => (row.key === 'paid_back' ? 'Refunds and paybacks' : categoryLabel(row.label))

// "October", or "October 2025" when that is not this year.
export function monthWords(month) {
  return month.slice(0, 4) === dayjs().format('YYYY') ? monthName(month) : monthTitle(month)
}

// The months a figure covers: "July to October".
export function spanWords(months) {
  const [first, last] = [months[0]?.month, months.at(-1)?.month]
  if (!first) return ''
  return first === last ? monthWords(first) : `${monthWords(first)} to ${monthWords(last)}`
}

// Whether months follow on from one another, with none left out between them.
const inARow = keys => keys.every((key, i) => i === 0 || dayjs(`${keys[i - 1]}-01`).add(1, 'month').format('YYYY-MM') === key)

// "July to October", or each of them named when some between are left out.
const asSpan = keys => (inARow(keys) ? spanWords(keys.map(month => ({ month }))) : joinWords(keys.map(monthWords)))

// What a change is measured over and against: `compared` is {recent, earlier} month keys.
// "from August to October", "in October", "in June, August and October".
export const recentPhrase = ({ recent }) => `${recent.length > 1 && inARow(recent) ? 'from' : 'in'} ${asSpan(recent)}`
export const earlierWords = compared => joinWords(compared.earlier.map(monthWords))

export function comparedWords({ recent, earlier }) {
  const these = asSpan(recent)
  if (recent.length === 1) {
    return `${these} against ${earlier.length === 1 ? '' : 'the average of '}${earlierWords({ earlier })}`
  }
  return `${these} against ${inARow([...earlier, ...recent]) ? 'the months before' : asSpan(earlier)}`
}

// What "before" means: nothing to add when the months follow on, their names when they do not.
export const beforeWords = ({ recent, earlier }) => (inARow([...earlier, ...recent]) ? 'before' : `in ${asSpan(earlier)}`)

// Why a finished month is left out, account by account.
export function shortWords(month) {
  const reasons = (month.short ?? []).map(({ name, from, through }) => {
    const day = date => `${dayjs(date).date()} ${monthWords(month.month)}`
    if (from > `${month.month}-01`) return `${name} starts only ${day(from)}`
    if (through < dayjs(`${month.month}-01`).endOf('month').format('YYYY-MM-DD')) return `${name} reaches only ${day(through)}`
    return `${name} has days missing in ${monthWords(month.month)}`
  })
  return reasons.length ? joinWords(reasons) : 'statements cover only part of it'
}

// What may be said of a category's change: nothing, that it is about the same, that it
// moves about from month to month, or by how much it changed.
export function changeKind(category) {
  if (category.moved == null) return null
  if (!category.moved) return 'same'
  return category.sustained === false ? 'varies' : 'changed'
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
