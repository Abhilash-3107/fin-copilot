import { usePrivacy } from '../contexts/PrivacyContext.jsx'

// Single source of truth for rendering a rupee amount as a string.
// `debitCredit` adds the signed prefix used in the transaction views; when it
// is omitted, a negative value still carries its − (a Kept tile in a month
// that went over, a category net after a big refund) but positives stay bare.
export function formatRupees(amount, { decimals = 2, debitCredit } = {}) {
  const n = Number(amount)
  const magnitude = Math.abs(n).toLocaleString('en-IN', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  })
  if (debitCredit === 'debit') return `−₹${magnitude}`
  if (debitCredit === 'credit') return `+₹${magnitude}`
  return n < 0 ? `−₹${magnitude}` : `₹${magnitude}`
}

// A figure shortened for a chart axis or a tight tile: lakh and crore, the way it is
// said in India. One decimal at most, no trailing zero: 150000 is ₹1.5L, 23000000 is
// ₹2.3Cr, 12000 is ₹12k, 950 is ₹950. A figure that rounds up to the next unit (99,960
// is almost a lakh) is written in that unit.
const UNITS = [['k', 1e3], ['L', 1e5], ['Cr', 1e7]]
export function formatRupeesCompact(amount) {
  const n = Number(amount)
  const sign = n < 0 ? '−' : ''
  const abs = Math.abs(n)
  let i = UNITS.length - 1
  while (i >= 0 && abs < UNITS[i][1]) i--
  if (i < 0) return `${sign}₹${Math.round(abs)}`
  let scaled = Math.round((abs / UNITS[i][1]) * 10) / 10
  // 100k is 1L and 100L is 1Cr.
  if (scaled >= 100 && i < UNITS.length - 1) {
    i++
    scaled = Math.round((abs / UNITS[i][1]) * 10) / 10
  }
  return `${sign}₹${scaled}${UNITS[i][0]}`
}

// What a hidden figure becomes where it has to be a plain string (a toast, a
// chart tooltip or tick) and cannot be blurred in place.
export const HIDDEN_FIGURE = '••••'
// Rupee amounts inside free text we do not build ourselves, such as an error, a warning
// or a sentence about a change that carries a note or a name. Money is written with ₹, Rs
// or INR before it (the sign on either side of the symbol), with "/-", "rupees", "lakh" or
// "crore" after it, and in any script's digits.
const NUMBER = String.raw`\p{Nd}(?:[\p{Nd},]*\p{Nd})?(?:\.\p{Nd}+)?`
const UNIT = String.raw`(?:\s?(?:lakhs?|lacs?|crores?|cr|k|l)(?![\p{L}\p{N}]))?`
const BEFORE = String.raw`(?:₹|(?<![\p{L}])(?:rs\.?|inr)(?![\p{L}]))`
const AFTER = String.raw`(?:\/-|\s?(?:rupees?|lakhs?|lacs?|crores?|inr|₹)(?![\p{L}]))`
const MONEY = new RegExp(
  String.raw`(?:[−+-]\s?)?${BEFORE}\s?[−-]?${NUMBER}${UNIT}(?:\/-)?|[−+-]?(?<![\p{Nd}.,])${NUMBER}${AFTER}`, 'giu',
)
export const maskRupees = text => text.replace(MONEY, HIDDEN_FIGURE)
// Chat shows the model's and the person's own words, where an amount can be a bare number:
// there every digit is a dot. The text keeps its length, so places in it still hold.
export const dotDigits = text => text.replace(/\p{Nd}/gu, digit => '•'.repeat(digit.length))
const HIDDEN_TITLE = 'Amounts hidden - press Shift+P to reveal'

// A figure hidden in place. The blurred text keeps the layout (it reads as
// deliberately hidden, not still loading) but is aria-hidden, because an
// aria-label on a plain span is not announced; a screen reader gets `label`
// instead. data-privacy-mask lets tests tell a masked figure from a leak.
function Masked({ text, label, className, style }) {
  return (
    <span className={className} style={style} title={HIDDEN_TITLE} data-masked>
      <span aria-hidden="true" data-privacy-mask className="blur-[max(5px,0.3em)] select-none">{text}</span>
      <span className="sr-only">{label}</span>
    </span>
  )
}

// An amount that arrives already written, as in an answer's words.
export function Figure({ text }) {
  const { hidden } = usePrivacy()
  return hidden ? <Masked text={text} label="Amount hidden" /> : text
}

// Polarity belongs here so no screen can drift: money out is plain ink with a
// minus (the colour of whatever it sits in), money in is the positive colour with
// a plus. The negative colour is for a change in the bad direction (Stat, Delta),
// never for a plain debit, so callers do not pass a colour for a payment.
const TONE = {
  positive: 'text-positive',
  negative: 'text-negative',
  muted: 'text-muted',
}

// Renders a rupee amount, honoring the global privacy mode. Figures use tabular
// numerals (.num), so a column of amounts lines up.
// `tone` colours it: 'auto' (default) is positive for money in (debitCredit
// 'credit') and the surrounding ink otherwise; 'neutral' never colours it;
// 'positive', 'negative' and 'muted' say it outright.
export default function Amount({ value, debitCredit, decimals = 2, tone = 'auto', className = '', style }) {
  const { hidden } = usePrivacy()
  const text = formatRupees(value, { decimals, debitCredit })
  const resolved = tone === 'auto' ? (debitCredit === 'credit' ? 'positive' : null) : TONE[tone] ? tone : null
  // An amount never breaks across lines, the sign from the figure least of all.
  const classes = ['num', 'whitespace-nowrap', resolved && TONE[resolved], className].filter(Boolean).join(' ')

  if (hidden) return <Masked text={text} label="Amount hidden" className={classes} style={style} />
  return <span className={classes} style={style}>{text}</span>
}

// A share of money, such as the kept rate: as private as the amounts it is
// computed from. `value` is a fraction (0.31 renders 31%). Not for confidence
// or accuracy, which say nothing about money.
export function Percent({ value, className = '', style }) {
  const { hidden } = usePrivacy()
  const text = `${Math.round(value * 100)}%`
  const classes = `num ${className}`.trim()

  if (hidden) return <Masked text={text} label="Percentage hidden" className={classes} style={style} />
  return <span className={classes} style={style}>{text}</span>
}

// A bank's reference for a payment: as private as the amount it can be traced by.
export function Reference({ value }) {
  const { hidden } = usePrivacy()
  if (hidden) return <Masked text={value} label="Reference hidden" />
  return <span className="num">{value}</span>
}

// Privacy-safe money strings for the places JSX cannot reach: toast messages,
// chart tooltips and axis ticks. `money` takes formatRupees' arguments; `tick`
// is the thousands label for a chart axis, `compact` the lakh and crore one.
export function useMoney() {
  const { hidden } = usePrivacy()
  return {
    money: (amount, options) => (hidden ? HIDDEN_FIGURE : formatRupees(amount, options)),
    tick: value => (hidden ? HIDDEN_FIGURE : `₹${Math.round(value / 1000)}k`),
    compact: value => (hidden ? HIDDEN_FIGURE : formatRupeesCompact(value)),
  }
}
