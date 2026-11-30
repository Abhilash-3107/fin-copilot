import Button from './ui/Button.jsx'
import { Dialog } from './ui/Dialog.jsx'

// Ask before doing something that cannot be taken back, or that the person might not
// have meant. Enter confirms; Escape and Cancel call `onCancel`.
// With `danger` (a delete, a reset) the dialog opens on Cancel and Enter never
// confirms from the dialog itself, so a stray Enter cannot destroy anything, and the
// confirm button is the destructive colour.
// Props: open, title, description, confirmLabel ('Confirm'), onConfirm, onCancel, danger.
export default function ConfirmDialog({ open, title, description, confirmLabel = 'Confirm', onConfirm, onCancel, danger }) {
  return (
    <Dialog
      open={open}
      title={title}
      size="sm"
      closable={false}
      onClose={onCancel}
      onConfirm={onConfirm}
      danger={danger}
      footer={(
        <>
          <Button data-autofocus={danger ? '' : undefined} onClick={onCancel}>Cancel</Button>
          <Button variant={danger ? 'danger' : 'primary'} onClick={onConfirm}>{confirmLabel}</Button>
        </>
      )}
    >
      {description && <p className="text-sm text-muted">{description}</p>}
    </Dialog>
  )
}
