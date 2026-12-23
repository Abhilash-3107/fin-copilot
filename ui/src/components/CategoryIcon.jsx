import {
  ArrowDownToLine, ArrowLeftRight, Car, CircleHelp, Clapperboard, Gift, GraduationCap,
  HeartPulse, House, Landmark, Plane, Repeat, Scissors, ShoppingBag, Sprout, Tag, Utensils, Zap,
} from 'lucide-react'

// One icon set, one weight, in the colour of the text around it. Chosen by the
// name of the top-level category; a category the person added gets the tag.
const ICONS = new Map([
  ['Food & Dining', Utensils],
  ['Shopping', ShoppingBag],
  ['Transport', Car],
  ['Bills & Utilities', Zap],
  ['Housing', House],
  ['Health', HeartPulse],
  ['Entertainment', Clapperboard],
  ['Travel', Plane],
  ['Education', GraduationCap],
  ['Finances', Landmark],
  ['Investments', Sprout],
  ['Personal Care', Scissors],
  ['Gifts & Donations', Gift],
  ['Transfers', ArrowLeftRight],
  ['Self Transfers', Repeat],
  ['Income', ArrowDownToLine],
  ['Uncategorized', CircleHelp],
])

export default function CategoryIcon({ category, size = 20, className = '' }) {
  const Icon = ICONS.get(category) ?? Tag
  return <Icon aria-hidden="true" size={size} strokeWidth={1.75} className={`shrink-0 ${className}`} />
}
