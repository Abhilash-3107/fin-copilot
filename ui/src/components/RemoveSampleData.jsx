import { useState } from 'react'
import { api } from '../lib/api.js'
import { reloadWithToast, useToast } from '../contexts/ToastContext.jsx'
import ConfirmDialog from './ConfirmDialog.jsx'
import Button from './ui/Button.jsx'
import { useDemoData } from '../contexts/DemoDataContext.jsx'
import { couldnt } from '../lib/errors.js'

// The one way out of the sample ledger, used by the banner and Settings > Your data. Asks
// first, removes only the sample rows, then reloads onto the dashboard so no page keeps
// figures from the data that just went.
// Without a className it is a kit button. A caller that draws it into its own strip (the
// banner) passes the classes it wants and gets a bare button, so the two never fight.
export default function RemoveSampleData({ className }) {
  const toast = useToast()
  // With no statement of the person's own left, the list of changes goes with the sample.
  const { mixed } = useDemoData()
  const [asking, setAsking] = useState(false)
  const [busy, setBusy] = useState(false)

  async function remove() {
    setAsking(false)
    setBusy(true)
    try {
      await api.delete('/data/demo')
      window.location.hash = '#/month'
      reloadWithToast('Sample data removed.', 'info')
    } catch (e) {
      toast(couldnt('remove the sample data', e), 'error', 5000)
      setBusy(false)
    }
  }

  return (
    <>
      {className ? (
        <button type="button" className={className} disabled={busy} onClick={() => setAsking(true)}>
          {busy ? 'Removing…' : 'Remove sample data'}
        </button>
      ) : (
        <Button disabled={busy} onClick={() => setAsking(true)}>
          {busy ? 'Removing…' : 'Remove sample data'}
        </Button>
      )}
      <ConfirmDialog
        open={asking}
        danger
        title="Remove the sample data?"
        description={mixed
          ? 'The sample transactions, people, groups and rule go away. Anything you added yourself stays.'
          : 'The sample transactions, people, groups and rule go away. Anything you added yourself stays, but the list of changes is cleared, so earlier edits can no longer be undone.'}
        confirmLabel="Remove sample data"
        onConfirm={remove}
        onCancel={() => setAsking(false)}
      />
    </>
  )
}
