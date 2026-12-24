import { useEffect } from 'react'
import Button from './ui/Button.jsx'
import { Dialog } from './ui/Dialog.jsx'
import { useToast } from '../contexts/ToastContext.jsx'

// Ask before doing something that cannot be taken back, or that the person might not
// have meant. Enter confirms; Escape and Cancel call `onCancel`.
// With `danger` (a delete, a reset) the dialog opens on Cancel and Enter never
// confirms from the dialog itself, so a stray Enter cannot destroy anything, and the
// confirm button is the destructive colour.
// Props: open, title, description, confirmLabel ('Confirm'), onConfirm, onCancel, danger, error
// (why the action was refused, shown in the dialog, which stays open and keeps its focus).
// `confirmDisabled` holds the confirm button while the question is still being worked out.
// `children` are controls that belong to the question, such as a checkbox: they sit under the
// description, and Tab reaches them before Cancel and the confirm button.
export default function ConfirmDialog({ open, title, description, confirmLabel = 'Confirm', onConfirm, onCancel, danger, error, children, confirmDisabled = false }) {
  // What earlier steps said is done with: it would only cover the question.
  const toast = useToast()
  useEffect(() => { if (open) toast?.clear?.() }, [open, toast])
  return (
    <Dialog
      open={open}
      title={title}
      size="sm"
      closable={false}
      onClose={onCancel}
      onConfirm={confirmDisabled ? undefined : onConfirm}
      danger={danger}
      footer={(
        <>
          <Button data-autofocus={danger ? '' : undefined} onClick={onCancel}>Cancel</Button>
          <Button variant={danger ? 'danger' : 'primary'} onClick={onConfirm} disabled={confirmDisabled}>{confirmLabel}</Button>
        </>
      )}
    >
      {description && <p className="text-sm text-muted">{description}</p>}
      {children && <div className="mt-4">{children}</div>}
      {error && <p role="alert" className="mt-3 text-sm text-negative">{error}</p>}
    </Dialog>
  )
}
