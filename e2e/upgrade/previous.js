// The release a ledger is made on: the published one, or, while a release is still on its way to
// PyPI, a wheel built here from its commit.
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { TEMP_PREFIX, installWheel, wheelPath } from '../global-setup.js'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

const flags = (dir, port) => ['--data-dir', dir, '--port', String(port), '--no-browser']

/** Start a published release as a user runs it. The first start downloads it. */
export const publishedLaunch = (version) => (dir, port) => ({
  cmd: 'uvx', args: ['--from', `finance-copilot==${version}`, 'finance-copilot', ...flags(dir, port)], cwd: os.tmpdir(),
})

/** Start a wheel installed into `venv`. */
export const installedLaunch = (venv) => (dir, port) => ({
  cmd: path.join(venv, 'bin', 'finance-copilot'), args: flags(dir, port), cwd: os.tmpdir(),
})

async function isPublished(version) {
  const res = await fetch(`https://pypi.org/pypi/finance-copilot/${version}/json`)
  if (res.ok) return true
  if (res.status === 404) return false
  throw new Error(`PyPI answered ${res.status} when asked for finance-copilot ${version}`)
}

/**
 * Build the wheel of `commit` (its full hash) from its own files and install it. The journey only talks to this
 * release through its API, so the interface is a placeholder page and Node is not needed.
 * @returns {string} the environment it is installed in; the caller removes it
 */
function installCommit(commit) {
  const root = mkdtempSync(path.join(os.tmpdir(), `${TEMP_PREFIX}previous-`))
  try {
    const [archive, source, out] = ['source.tar', 'source', 'dist'].map((name) => path.join(root, name))
    const git = (...args) => execFileSync('git', args, { cwd: repoRoot, stdio: ['ignore', 'ignore', 'pipe'] })
    try {
      git('cat-file', '-e', `${commit}^{commit}`)
    } catch {
      git('fetch', '--quiet', '--depth', '1', 'origin', commit) // a shallow clone, as CI has
    }
    git('archive', '--output', archive, commit)
    mkdirSync(path.join(source, 'ui', 'dist', 'assets'), { recursive: true })
    execFileSync('tar', ['-xf', archive, '-C', source])
    writeFileSync(path.join(source, 'ui', 'dist', 'index.html'), '<!doctype html><title>Upgrade journey</title>\n')
    writeFileSync(path.join(source, 'ui', 'dist', 'assets', 'placeholder.txt'), 'The app serves this folder and does not start without it.\n')
    execFileSync('uv', ['build', '--quiet', '--wheel', '--out-dir', out, source], { stdio: ['ignore', 'ignore', 'inherit'] })
    return installWheel(wheelPath(out))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

/**
 * How to start `version`: from PyPI when it is there, else built from `commit`.
 * @returns {Promise<{ launch: Function, origin: string, remove: () => void }>}
 */
export async function previousRelease({ version, commit }) {
  if (commit === undefined || (await isPublished(version))) {
    return { launch: publishedLaunch(version), origin: 'PyPI', remove: () => {} }
  }
  const venv = installCommit(commit)
  return { launch: installedLaunch(venv), origin: `commit ${commit}`, remove: () => rmSync(venv, { recursive: true, force: true }) }
}
