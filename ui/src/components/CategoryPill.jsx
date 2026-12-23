import CategoryIcon from './CategoryIcon.jsx'

// The category of a transaction as a list row shows it: its icon and name, with a
// question mark and the accent while it is a best guess. One whose guess the server is
// holding back (waiting_on_pair: it could be a move between your own accounts, so the
// money figures count it as not categorised) says so in plain words, with the old guess
// as small text, so a row never claims a category the figures do not use.
export const WAITING_WORDS = 'Not categorised - maybe a move between your accounts'

export function categoryText(ann) {
  return ann.subcategory ? `${ann.category} › ${ann.subcategory}` : ann.category
}

export default function CategoryPill({ txn, ann }) {
  if (txn.waiting_on_pair) {
    return (
      <span className="inline-flex flex-col items-start gap-0.5 text-sm">
        <span className="font-medium text-warning">{WAITING_WORDS}</span>
        {ann && <span className="text-muted">Guess was {categoryText(ann)}</span>}
      </span>
    )
  }
  const category = ann?.category && ann.category !== 'Uncategorized' ? ann.category : null
  const guess = Boolean(category && txn.guess)
  const tone = guess ? 'text-accent' : category ? 'text-ink' : 'text-muted'
  return (
    <span data-guess={guess || undefined} className={`inline-flex min-w-0 items-start gap-2 text-sm ${tone}`}>
      <CategoryIcon category={category ?? 'Uncategorized'} size={16} className="mt-0.5" />
      <span className="min-w-0">
        {category ? categoryText(ann) : 'Not categorised'}
        {guess && <span aria-hidden="true">?</span>}
      </span>
      {guess && <span className="sr-only">, best guess</span>}
    </span>
  )
}
