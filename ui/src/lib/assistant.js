import { maskRupees } from '../components/Amount.jsx'

// Words shared by the places an assistant's request is shown.

/** The server's name for who asked; "Another app" is not a name inside a sentence. */
export const askedBy = actor => (actor === 'Another app' ? 'another app' : actor)

/** A sentence from the server, with its amounts covered while they are hidden. */
export const said = (text, hidden) => (hidden ? maskRupees(String(text ?? '')) : String(text ?? ''))
