import { useState } from 'react'
import ConfirmDialog from './ConfirmDialog.jsx'
import { Button } from './ui'
import { api } from '../lib/api.js'
import { useToast } from '../contexts/ToastContext.jsx'
import { useChangeMessage } from '../lib/undo.js'
import { couldnt } from '../lib/errors.js'
import { deleteDescription } from '../lib/statementDelete.js'
import { shortName } from '../lib/text.js'
import { statementSpan } from '../lib/dates.js'

// The way back from a wrong file, on the month it was just added to: the same question
// Statements asks before it deletes one.
export default function RemoveStatement({ id, onRemoved }) {
  const toast = useToast()
  const say = useChangeMessage()
  const [statement, setStatement] = useState(null)

  async function ask() {
    try {
      const found = (await api.get('/statements')).find(s => s.id === id)
      if (found) setStatement(found)
      else onRemoved()
    } catch (e) {
      toast(couldnt('find that statement', e), 'error', { duration: 0 })
    }
  }

  async function remove() {
    setStatement(null)
    try {
      const gone = await api.delete(`/statements/${id}`)
      say(`Removed ${shortName(statement.account_label)} - ${statementSpan(statement)}`, gone?.change_id, { type: 'info' })
      onRemoved()
    } catch (e) {
      toast(couldnt('remove it', e), 'error', { duration: 0 })
    }
  }

  return (
    <>
      <Button variant="ghost" onClick={ask}>Remove</Button>
      <ConfirmDialog
        open={statement != null}
        title="Delete this statement?"
        description={deleteDescription(statement)}
        confirmLabel="Delete"
        onConfirm={remove}
        onCancel={() => setStatement(null)}
        danger
      />
    </>
  )
}
