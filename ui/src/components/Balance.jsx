import Amount from './Amount.jsx'
import { cx } from './ui/cx.js'

// One person's balance as a sentence: "Neha owes you ₹440", "You owe Ravi ₹300", or
// "Settled". A balance under half a rupee is settled, the same line the group cards draw.
// Positive means they owe you. A debt is something to settle, not a failure, so what you
// owe is a warning colour, not the negative one.
export function isSettled(balance) {
  return Math.abs(balance ?? 0) < 0.5
}

export function Money({ value }) {
  return <Amount value={value} decimals={Number.isInteger(value) ? 0 : 2} />
}

// `short` drops the name where the line already sits beside it: "owes you ₹440".
export default function Balance({ name, balance, className, short = false }) {
  if (isSettled(balance)) return <span className={cx('text-muted', className)}>Settled</span>
  const owesYou = balance > 0
  return (
    <span className={cx('num', owesYou ? 'text-positive' : 'text-warning', className)}>
      {owesYou ? `${short ? '' : `${name} `}owes you ` : `${short ? 'you owe ' : `You owe ${name} `}`}<Money value={Math.abs(balance)} />
    </span>
  )
}
