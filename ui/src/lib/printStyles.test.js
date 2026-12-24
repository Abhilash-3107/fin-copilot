// @vitest-environment node
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const css = fs.readFileSync(path.resolve(import.meta.dirname, '../index.css'), 'utf8')
const print = css.slice(css.indexOf('@media print'))

// A blur prints as a picture in which the digits can be made out. Vitest applies no styles,
// so this reads the rules; the journeys read the printed page.
describe('printing with amounts hidden', () => {
  it('leaves no masked value to be seen, wrapped or not', () => {
    expect(print).toMatch(/^\s*\[data-privacy-mask\] \{ visibility: hidden; \}/m)
  })

  it('puts dots in place of a wrapped figure', () => {
    expect(print).toMatch(/\[data-masked\] > \[data-privacy-mask\] \{ display: none; \}/)
    expect(print).toMatch(/\[data-masked\]::after \{ content: "\\2022\\2022\\2022\\2022"; \}/)
  })
})
