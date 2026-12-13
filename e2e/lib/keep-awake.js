// Keep a developer's Mac awake while the journeys run.
//
// The suite takes about a minute. A Mac that goes to sleep in the middle of it stops every
// process at once (the runner, the browsers, the apps under test), and when it wakes the
// wall-clock deadlines have passed: "Server did not announce ... healthy within 90s" and
// fixture timeouts, on whichever journeys were starting, with an empty server log because
// nothing ran. The 16-minute run that showed this had slept for 15 of them. `caffeinate -i`
// holds off idle sleep for as long as the process it watches is alive.
import { spawn } from 'node:child_process'

/**
 * Hold off idle sleep until the process `pid` exits. Does nothing off macOS, where CI
 * machines do not sleep. Returns the caffeinate child, or null.
 */
export function keepAwake(pid = process.pid) {
  if (process.platform !== 'darwin') return null
  const child = spawn('caffeinate', ['-i', '-w', String(pid)], { stdio: 'ignore', detached: true })
  // A machine without caffeinate (it ships with macOS) is not a reason to fail the run.
  child.on('error', () => {})
  child.unref()
  return child
}
