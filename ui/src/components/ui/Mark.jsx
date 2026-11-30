/**
 * The product mark: ledger rules ending in the double rule an accountant draws
 * under a final total. It takes the colour of the text around it.
 * Decorative unless given a `title`. Size it with `className` (default size-5).
 */
export default function Mark({ title, className = 'size-5' }) {
  const a11y = title ? { role: 'img', 'aria-label': title } : { 'aria-hidden': 'true' }
  return (
    <svg viewBox="0 0 22 22" fill="none" className={`shrink-0 ${className}`} {...a11y}>
      <g stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
        <path d="M3 5h16M3 10h11" />
        <path d="M3 15.2h16M3 18.6h16" />
      </g>
    </svg>
  )
}
