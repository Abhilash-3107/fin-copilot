import { useRef, useState } from 'react'
import { Download, Database, Trash2, Upload } from 'lucide-react'
import { api, downloadFile } from '../lib/api.js'
import { reloadWithToast, useToast } from '../contexts/ToastContext.jsx'
import ConfirmDialog from './ConfirmDialog.jsx'
import { Button, Checkbox } from './ui'
import RemoveSampleData from './RemoveSampleData.jsx'
import RestorePoints from './RestorePoints.jsx'
import { useDemoData } from '../contexts/DemoDataContext.jsx'
import { couldnt } from '../lib/errors.js'
import { count } from '../lib/plural.js'

// Data management (4.14): export (CSV/JSON), full DB backup and restore, and
// delete-everything, which keeps a restore point unless the saved copies go too.
// Downloads go through the token-aware client so they work under API-token auth.
export default function DataSettings() {
  const toast = useToast()
  const { removable, mixed } = useDemoData()
  const [busy, setBusy] = useState(null) // 'csv' | 'json' | 'backup' | 'restore' | 'delete'
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [deleteCopies, setDeleteCopies] = useState(false)
  const [restoreFile, setRestoreFile] = useState(null)
  const fileInput = useRef(null)

  async function download(kind, path, name) {
    setBusy(kind)
    try {
      await downloadFile(path, name)
    } catch (e) {
      toast(couldnt('download', e), 'error')
    } finally {
      setBusy(null)
    }
  }

  function pickRestoreFile(e) {
    const file = e.target.files?.[0]
    // Reset so picking the same file again after a cancel still fires onChange.
    e.target.value = ''
    if (file) setRestoreFile(file)
  }

  async function restore() {
    const file = restoreFile
    setRestoreFile(null)
    setBusy('restore')
    try {
      const form = new FormData()
      form.append('file', file)
      const r = await api.upload('/data/restore', form)
      // Hard reload so every page drops caches from the replaced ledger; the
      // message is shown by the reloaded app.
      const message = `Restored ${count(r.transactions, 'transaction')} from ${file.name}. `
        + `Your previous data was saved as ${r.safety_copy}.`
      // Something to act on: it stays until closed.
      if (r.key_removed) {
        reloadWithToast(
          `${message} Your AI provider's API key was removed because this backup uses another address. `
            + 'Enter it again in Settings > Categorising.',
          'info', 0,
        )
      } else reloadWithToast(message, 'success')
    } catch (e) {
      toast(couldnt('restore', e), 'error', 8000)
      setBusy(null)
    }
  }

  // The box is unticked every time: taking the copies too is asked for each time.
  function askToDelete() {
    setDeleteCopies(false)
    setConfirmDelete(true)
  }

  async function deleteEverything() {
    setConfirmDelete(false)
    setBusy('delete')
    try {
      const answer = await api.post('/data/delete-all', { delete_saved_copies: deleteCopies })
      // What was asked to be gone and is not: said in one message that stays until closed.
      const problems = []
      if (deleteCopies && answer.traces_left) {
        problems.push(
          "Your data is deleted, but traces of it can stay in the app's data folder while another program has finance.db open. "
            + 'Close that program, then restart Finance Copilot.',
        )
      }
      if (answer.copies_left.length > 0) {
        if (problems.length === 0) problems.push('All data and settings deleted.')
        problems.push(
          `Some saved copies could not be removed: ${answer.copies_left.join(', ')}. `
            + "Delete them yourself from the app's data folder or its restore-points folder.",
        )
      }
      // Hard reload so every page drops its now-empty caches.
      if (problems.length > 0) reloadWithToast(problems.join(' '), 'error', 0)
      else reloadWithToast('All data and settings deleted. Your categories are kept.', 'info')
    } catch (e) {
      toast(couldnt('delete', e), 'error')
      setBusy(null)
    }
  }

  return (
    <div className="space-y-8">
      {removable && (
        <section aria-labelledby="sample-title">
          <h2 id="sample-title" className="mb-1 text-base font-medium text-ink">Sample data</h2>
          <p className="mb-3 max-w-xl text-sm text-muted">
            {mixed
              ? 'The bundled sample transactions are still here next to your own statements. '
              : 'You are looking at the bundled sample data, not your own. '}
            Removing it deletes the sample transactions, people, groups and rule and
            nothing else.
          </p>
          <RemoveSampleData />
        </section>
      )}

      <section aria-labelledby="export-title">
        <h2 id="export-title" className="mb-1 text-base font-medium text-ink">Export</h2>
        <p className="mb-3 max-w-xl text-sm text-muted">
          Download your transactions with their current categories as a CSV or JSON file -
          your data stays yours and portable.
        </p>
        <div className="flex flex-wrap gap-3">
          <Button icon={Download} disabled={busy === 'csv'}
            onClick={() => download('csv', '/transactions/export?format=csv', 'transactions.csv')}>
            {busy === 'csv' ? 'Preparing…' : 'Export CSV'}
          </Button>
          <Button icon={Download} disabled={busy === 'json'}
            onClick={() => download('json', '/transactions/export?format=json', 'transactions.json')}>
            {busy === 'json' ? 'Preparing…' : 'Export JSON'}
          </Button>
        </div>
      </section>

      <section aria-labelledby="backup-title">
        <h2 id="backup-title" className="mb-1 text-base font-medium text-ink">Backup</h2>
        <p className="mb-3 max-w-xl text-sm text-muted">
          Download a complete snapshot of your database - transactions, categories,
          remembered payees, and settings - as a single file you can keep or restore. Your AI
          provider's API key is left out. Statements you deleted in the last 30 days are still in
          it, and so are names and notes you have changed in the last 12 months.
        </p>
        <div className="flex flex-wrap gap-3">
          <Button icon={Database} disabled={busy === 'backup'}
            onClick={() => download('backup', '/data/backup', 'finance-copilot-backup.db')}>
            {busy === 'backup' ? 'Preparing…' : 'Download backup'}
          </Button>
          <Button icon={Upload} disabled={busy === 'restore'} onClick={() => fileInput.current?.click()}>
            {busy === 'restore' ? 'Restoring…' : 'Restore from backup'}
          </Button>
          <input
            ref={fileInput}
            type="file"
            accept=".db,application/x-sqlite3,application/vnd.sqlite3"
            className="hidden"
            aria-label="Backup file to restore"
            onChange={pickRestoreFile}
          />
        </div>
      </section>

      <RestorePoints />

      <section aria-labelledby="delete-title">
        <h2 id="delete-title" className="mb-1 text-base font-medium text-ink">Delete everything</h2>
        <p className="mb-3 max-w-xl text-sm text-muted">
          Remove all statements, transactions, categories you've assigned, people, groups,
          remembered payees, and your settings (AI model and API key, when to ask you,
          developer mode, your rules and dismissed ones). The category list itself is kept.
          A copy of your data is saved first, unless you choose to delete the saved copies too.
        </p>
        <Button variant="danger" icon={Trash2} onClick={askToDelete} disabled={busy === 'delete'}>
          {busy === 'delete' ? 'Deleting…' : 'Delete all data'}
        </Button>
      </section>

      <ConfirmDialog
        open={restoreFile !== null}
        danger
        title="Restore from this backup?"
        description={`Everything in the app now - statements, transactions, categories, people, groups, remembered payees, and settings - will be replaced with the contents of ${restoreFile?.name ?? 'the backup'}. Your current data is first saved as a restore point in the app's restore-points folder, and your AI provider's API key is kept, unless the backup uses another address.`}
        confirmLabel="Replace and restore"
        onConfirm={restore}
        onCancel={() => setRestoreFile(null)}
      />

      <ConfirmDialog
        open={confirmDelete}
        danger
        title="Delete all data?"
        description="This removes every statement, transaction, category assignment, person, group, and all remembered payees, plus your settings: AI model and API key, when to ask you, developer mode, your rules, and dismissed rules. Your category list is kept. Copies of your data stay in the app's data folder unless you delete the saved copies too. Copies made by older versions can include your API key."
        confirmLabel="Delete everything"
        onConfirm={deleteEverything}
        onCancel={() => setConfirmDelete(false)}
      >
        <Checkbox
          // The label wraps: the box sits on its first line.
          className="items-start! pointer-coarse:min-h-11 [&>span:first-child]:mt-0.5"
          label="Also delete the saved copies. This can't be undone."
          checked={deleteCopies}
          onChange={e => setDeleteCopies(e.target.checked)}
        />
      </ConfirmDialog>
    </div>
  )
}
