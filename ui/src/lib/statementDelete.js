import { statementSpan } from './dates.js'

// What deleting a statement says, on Statements and on the month it was just added to.
// Transactions that another statement also covered were skipped when that one was added (or
// moved in), so they go for good: one plain sentence.
export function deleteDescription(statement) {
  if (!statement) return ''
  const shared = statement.shared_with_others ?? 0
  const sentence = shared > 0
    ? ` ${shared} of its transactions ${shared === 1 ? 'is' : 'are'} also in another statement, which did not add ${shared === 1 ? 'it' : 'them'} again, so deleting this removes ${shared === 1 ? 'it' : 'them'} for good.`
    : ''
  return `This will permanently remove "${statement.account_label} - ${statementSpan(statement)}" and all its transactions.${sentence} This can't be undone.`
}
