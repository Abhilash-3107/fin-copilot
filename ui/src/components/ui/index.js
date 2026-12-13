// The component kit. Screens import from here:
//   import { Button, Card, DataTable } from '../components/ui'
// Each file opens with a comment that documents its props.
export { default as Button } from './Button.jsx'
export { default as IconButton } from './IconButton.jsx'
export { Field, Input, Select, Checkbox, Switch, SearchInput } from './Field.jsx'
export { Card, CardHeader, Section } from './Card.jsx'
export { default as Pill } from './Pill.jsx'
export { default as DataTable } from './DataTable.jsx'
export { default as Stat } from './Stat.jsx'
export { Page, PageHeader, COLUMN } from './Page.jsx'
export { default as EmptyState } from './EmptyState.jsx'
export { default as InlineError } from './InlineError.jsx'
export { default as Skeleton } from './Skeleton.jsx'
export { Dialog, Drawer } from './Dialog.jsx'
export { ToastStack } from './Toast.jsx'
export { default as Tooltip } from './Tooltip.jsx'
export { default as Kbd } from './Kbd.jsx'
// Chart is not re-exported here: it registers Chart.js on import, and a screen without a
// chart should not pay for it. Import it from './Chart.jsx' where it is drawn.
export { default as Mark } from './Mark.jsx'
