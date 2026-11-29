import { createElement } from 'react'
import { ArrowDown, ArrowUp } from 'lucide-react'
import Amount from '../Amount.jsx'
import { cx } from './cx.js'

/**
 * One figure with its label, and optionally how it moved.
 *
 *   <Stat label="Out" value={<Amount value={out} decimals={0} />}
 *         delta={out - lastMonth} deltaLabel="October" goodWhen="down" />
 *
 * - label, value: the figure. `value` is a node, so pass an <Amount> (privacy mode
 *   then covers it). `lead` makes it the 32px answer figure: one per screen.
 * - delta (rupees, signed) and deltaLabel (the comparison's name): shown as an
 *   arrow, the size of the move and "vs <label>". Leave `delta` out, or null, when
 *   there is no like-for-like comparison: nothing is drawn, not a dash.
 * - goodWhen: 'up' (default) or 'down'. Money in is good going up, money out is
 *   good going down. The move is positive coloured when it went the good way,
 *   negative coloured when it went the bad way, muted when it did not move. The
 *   direction is also written in words, so colour is never the only signal.
 * - sub: a note under the figure ("not part of Out").
 * - bare: no border, radius or background of its own, for a tile that is one cell of a
 *   container that draws them (a strip of tiles divided by hairlines). The container,
 *   or a className such as bg-surface, then supplies the ground the figure sits on.
 * - as: the element, 'div' by default; pass a router Link (with `to`) or 'a' to make
 *   the whole tile a link.
 */
export default function Stat({
  label, value, delta, deltaLabel, goodWhen = 'up', sub, lead = false, bare = false, as = 'div', className, ...rest
}) {
  return createElement(
    as,
    { ...rest, className: cx('block min-w-0 p-4', !bare && 'rounded-panel border border-border bg-surface', className) },
    <dl>
      <dt className="text-sm text-muted">{label}</dt>
      <dd className={cx('num mt-1 text-ink', lead ? 'text-[2rem] font-bold leading-10' : 'text-2xl font-medium leading-8')}>{value}</dd>
      {delta != null && deltaLabel && <Move delta={delta} label={deltaLabel} goodWhen={goodWhen} />}
      {sub && <dd className="mt-1 text-xs text-muted">{sub}</dd>}
    </dl>,
  )
}

function Move({ delta, label, goodWhen }) {
  // Decide on the whole rupee that is drawn, so float noise never colours a "₹0".
  const rupees = Math.round(delta)
  if (rupees === 0) return <dd className="mt-1 text-xs text-muted">same as {label}</dd>
  const up = rupees > 0
  const good = (goodWhen === 'up') === up
  const Arrow = up ? ArrowUp : ArrowDown
  return (
    <dd className={cx('num mt-1 flex items-center gap-1 text-xs', good ? 'text-positive' : 'text-negative')}>
      <Arrow size={12} aria-hidden="true" />
      <span className="sr-only">{up ? 'Up' : 'Down'}</span>
      <Amount value={Math.abs(rupees)} decimals={0} /> vs {label}
    </dd>
  )
}
