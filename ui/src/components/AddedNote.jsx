import { Link } from 'react-router-dom'
import Note from './Note.jsx'
import RemoveStatement from './RemoveStatement.jsx'
import { Button } from './ui'
import { monthName } from '../lib/months.js'
import { count, joinWords } from '../lib/plural.js'

// What the files just added brought, said on the month they went to. It counts every file
// of the drop: the ones still being sent, and the ones that did not go in, by name.
export default function AddedNote({ added, onRemoved }) {
  const { transactions, pending = 0, asking = [], failed = [], months = [], statements = [] } = added
  const title = transactions === 0 && pending > 0
    ? 'Adding your files'
    : `${count(transactions, 'transaction')} added${months.length > 1 ? `, across ${joinWords(months.map(monthName))}` : ''}`
  const lines = [
    added.already > 0 && `${added.already} ${added.already === 1 ? 'was' : 'were'} already in your ledger.`,
    added.unchecked && 'No running balance in a file, so it could not be checked.',
    added.transfers > 0 && `${count(added.transfers, 'transfer')} paired with your other accounts.`,
    added.account && `They are in a new account, ${added.account.label}.`,
    pending > 0 && `${count(pending, 'more file')} ${pending === 1 ? 'is' : 'are'} still being added.`,
    ...asking.map(name => `${name} asks a question before it can be added.`),
    ...failed,
  ].filter(Boolean)
  const unfinished = asking.length > 0 || failed.length > 0
  const actions = [
    unfinished && <Button key="open" as={Link} to="/add">{asking.length ? 'Answer it' : 'Add another'}</Button>,
    added.account && <Button key="name" as={Link} to="/statements">Name the account</Button>,
    statements.length === 1 && pending === 0 && <RemoveStatement key="remove" id={statements[0].id} onRemoved={onRemoved} />,
    statements.length > 1 && <Button key="list" variant="ghost" as={Link} to="/statements">Open Statements</Button>,
  ].filter(Boolean)
  return (
    <Note
      quiet
      stack
      role="status"
      title={title}
      sub={lines.join(' ') || null}
      action={actions.length > 0 && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    />
  )
}
