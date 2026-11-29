import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { test } from 'node:test'
import { keepAwake } from './keep-awake.js'

test('on macOS the run holds an idle-sleep assertion, and lets go when it ends', { skip: process.platform !== 'darwin' }, async () => {
  // A stand-in for the runner: a process that ends when told to.
  const { spawn } = await import('node:child_process')
  const runner = spawn('sleep', ['30'], { stdio: 'ignore' })
  const caffeinate = keepAwake(runner.pid)
  assert.ok(caffeinate?.pid, 'caffeinate started')
  const assertions = () => execFileSync('pmset', ['-g', 'assertions'], { encoding: 'utf8' })
  assert.match(assertions(), new RegExp(`pid ${caffeinate.pid}\\(caffeinate\\).*PreventUserIdleSystemSleep`))
  runner.kill()
  await new Promise((resolve) => runner.once('exit', resolve))
  await new Promise((resolve) => setTimeout(resolve, 500))
  assert.doesNotMatch(assertions(), new RegExp(`pid ${caffeinate.pid}\\(caffeinate\\)`))
})

test('elsewhere it does nothing', { skip: process.platform === 'darwin' }, () => {
  assert.equal(keepAwake(), null)
})
