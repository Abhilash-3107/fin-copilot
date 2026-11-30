// @vitest-environment node
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { ESLint } from 'eslint'
import config, { hexBan, legacyHexFiles } from '../../eslint.config.js'

// A hex colour in JSX or JS fails lint. The one escape is `legacyHexFiles`: the
// files that still carry hex from before the token layer. Each screen's part of
// R5 deletes its own lines, and the final part ships with the list empty.

const root = path.resolve(import.meta.dirname, '../..')
const eslint = new ESLint({ cwd: root, overrideConfigFile: true, overrideConfig: config })
const hexRule = id => id === 'no-restricted-syntax'

async function hexMessages(code, filePath) {
  const [res] = await eslint.lintText(code, { filePath: path.join(root, filePath) })
  return res.messages.filter(m => hexRule(m.ruleId))
}

describe('hex ban', () => {
  it('fails a hex colour in a className string', async () => {
    expect(await hexMessages('export const A = () => <p className="text-[#64748b]">x</p>\n', 'src/components/Fresh.jsx')).toHaveLength(1)
  })

  it('fails a hex colour in a style object, a template string and an object value', async () => {
    const code = [
      'export const a = { color: "#fff" }',
      'export const b = `bg-[#1a1d27] ${a}`',
      'export const c = <i style={{ borderColor: \'#6366f1\' }} />',
    ].join('\n')
    expect(await hexMessages(code, 'src/lib/fresh.jsx')).toHaveLength(3)
  })

  it('fails the 3, 4, 6 and 8 digit forms', async () => {
    const code = 'export const x = ["#abc", "#abcd", "#aabbcc", "#aabbccdd"]\n'
    expect(await hexMessages(code, 'src/lib/fresh.js')).toHaveLength(4)
  })

  it('leaves ordinary text and anchors alone', async () => {
    const code = 'export const x = ["#main", "Order #1", "#address", "https://x.test/#section"]\n'
    expect(await hexMessages(code, 'src/lib/fresh.js')).toHaveLength(0)
  })

  it('leaves 5 and 7 digit runs alone: no CSS colour has that length', async () => {
    const code = 'export const x = ["Order #12345", "#1234567", "ref #abcde", "#abcdef0"]\n'
    expect(await hexMessages(code, 'src/lib/fresh.js')).toHaveLength(0)
  })

  // Known and accepted: a 3 or 4 character word of hex letters or digits after a hash is
  // a valid CSS colour, so text like "#123" or "#add" is flagged too. Write it in plain
  // words ("number 123") instead of an exemption.
  it('also flags text that reads like a short colour, such as "#123" or "#add"', async () => {
    expect(await hexMessages('export const x = ["#123", "#add"]\n', 'src/lib/fresh.js')).toHaveLength(2)
  })

  it('fails the colour functions in a string, a template and a style value', async () => {
    const code = [
      'export const a = "bg-[rgb(10_20_30)]"',
      'export const b = `border-[rgba(0,0,0,0.5)] ${a}`',
      'export const c = { color: "hsl(210 40% 50%)" }',
      'export const d = { color: "hsla(210, 40%, 50%, 0.5)" }',
    ].join('\n')
    expect(await hexMessages(code, 'src/lib/fresh.js')).toHaveLength(4)
  })

  it('leaves words that merely end in a colour function name alone', async () => {
    const code = 'export const x = ["the rgb value", "morgb(", "shsl(x"]\n'
    expect(await hexMessages(code, 'src/lib/fresh.js')).toHaveLength(0)
  })

  it('does not apply to tests', async () => {
    expect(await hexMessages('export const x = "#ffffff"\n', 'src/lib/fresh.test.js')).toHaveLength(0)
  })

  // The list is empty once every screen is on tokens; the exemption is only checkable while it has a file.
  it.skipIf(legacyHexFiles.length === 0)('does not apply to a legacy file', async () => {
    expect(await hexMessages('export const x = "#ffffff"\n', legacyHexFiles[0])).toHaveLength(0)
  })
})

// These lint real files in-process; on a busy machine (the whole suite runs in parallel)
// that outlasts the 5s default and fails a correct tree.
const LINT_TIMEOUT = 60_000

describe('legacyHexFiles', () => {
  it('is sorted and has no duplicates', () => {
    expect(legacyHexFiles).toEqual([...new Set(legacyHexFiles)].sort())
  })

  it('names only files that still carry a hex colour, so a cleaned file must leave the list', async () => {
    const strict = new ESLint({
      cwd: root,
      overrideConfigFile: true,
      overrideConfig: [...config, { files: legacyHexFiles, rules: { 'no-restricted-syntax': ['error', ...hexBan] } }],
    })
    const stale = []
    for (const file of legacyHexFiles) {
      expect(fs.existsSync(path.join(root, file)), `${file} exists`).toBe(true)
      const [res] = await strict.lintFiles([file])
      if (!res.messages.some(m => hexRule(m.ruleId))) stale.push(file)
    }
    expect(stale).toEqual([])
  }, LINT_TIMEOUT)

  it('covers every file with a hex colour, so lint passes today', async () => {
    const results = await eslint.lintFiles(['src'])
    const offenders = results.filter(r => r.messages.some(m => hexRule(m.ruleId))).map(r => path.relative(root, r.filePath))
    expect(offenders).toEqual([])
  }, LINT_TIMEOUT)
})
