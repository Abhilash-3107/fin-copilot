// Marks that reorder the text around them (embeddings, overrides and isolates). A name or
// an answer carrying one could turn an amount back to front, so they are taken out where
// such text is drawn. The joiners some scripts need are not among them.
const REORDERING = /[\u202A-\u202E\u2066-\u2069]/g

export const plainDirection = text => String(text ?? '').replace(REORDERING, '')
