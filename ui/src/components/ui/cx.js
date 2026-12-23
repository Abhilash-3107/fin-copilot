// Joins class names, lists of them included, skipping anything falsy. The kit builds its classes from
// tokens; a caller's `className` adds layout (margin, width, grid placement) and
// is not meant to override a kit colour or size.
export const cx = (...parts) => parts.flat(Infinity).filter(Boolean).join(' ')
