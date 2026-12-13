import { Dialog } from './ui/Dialog.jsx'

// A contained modal for forms that should not live inline on the page (add a person,
// move a statement). Escape, the Close button and a click on the backdrop call
// `onClose`. `width` is an optional class for the panel, such as 'w-[40rem]'.
// This is the kit's Dialog (components/ui/Dialog.jsx) under its older name.
export default function Modal({ open, title, onClose, children, width }) {
  return <Dialog open={open} title={title} onClose={onClose} className={width}>{children}</Dialog>
}
