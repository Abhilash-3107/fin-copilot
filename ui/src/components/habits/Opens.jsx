import { ChevronRight } from 'lucide-react'

// The mark at the end of a row that opens something.
export default function Opens() {
  return <ChevronRight aria-hidden="true" size={16} className="shrink-0 text-muted" />
}

// A name and its figure on one line. A figure too wide to sit beside the name moves under it.
export function Named({ figure, children }) {
  return (
    <span className="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-x-3">
      <span className="min-w-[min(100%,6rem)] flex-[1_0_min-content]">{children}</span>
      <span className="ml-auto">{figure}</span>
    </span>
  )
}
