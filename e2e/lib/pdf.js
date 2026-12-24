// The words of a printed page. Read with the app's own PDF reader (pdfplumber), from the
// installed wheel or the checkout, so the journeys need no reader of their own.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { serverMode, wheelBin } from '../global-setup.js'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const READ = 'import sys, pdfplumber\nwith pdfplumber.open(sys.argv[1]) as pdf:\n    print("\\n".join(p.extract_text() or "" for p in pdf.pages))'

export function pdfText(buffer) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'fc-e2e-pdf-'))
  try {
    const file = path.join(dir, 'page.pdf')
    writeFileSync(file, buffer)
    const wheel = serverMode() === 'wheel'
    const cmd = wheel ? path.join(path.dirname(wheelBin()), 'python') : 'uv'
    const args = wheel ? ['-I', '-c', READ, file] : ['run', 'python', '-c', READ, file]
    return execFileSync(cmd, args, { cwd: wheel ? dir : repoRoot, encoding: 'utf8' })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** The current page as it prints on A4, and how many sheets that takes. */
export async function printed(page) {
  const pdf = await page.pdf({ format: 'A4', preferCSSPageSize: true, printBackground: true })
  return { pdf, sheets: (pdf.toString('latin1').match(/\/Type\s*\/Page[^s]/g) ?? []).length }
}
