// The pictures in the README, taken again from the built app with its sample data:
//
//     (cd ui && npm run build) && (cd e2e && node readme-shots.js)
//
// The day is fixed, so a picture changes only when the screen does. Nothing here touches a
// real ledger: the app runs on a temporary folder, with the model stub as its model.
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from '@playwright/test'
import { readyChat } from './lib/chat.js'
import { killTree, makeApi, startServer, TODAY } from './lib/server.js'
import { startStubModel } from './stub-model.js'

const OUT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../docs/screenshots')
const SHOTS = [
  ['this-month', '/month/2026-10'],
  ['check', '/check'],
  ['money-map', '/money-map'],
  ['ask-solon', '/ask'],
]

const dataDir = mkdtempSync(path.join(os.tmpdir(), 'fc-readme-'))
const stub = await startStubModel()
let server, browser
try {
  server = await startServer(dataDir, stub.url, {
    today: TODAY,
    // The model that passes the check today, so the picture shows what someone who has Solon sees.
    env: { OLLAMA_MODEL: 'gpt-6-luna' },
  })
  const api = makeApi(server.url)
  await api.post('/data/demo')
  await readyChat({ api, stub })
  browser = await chromium.launch()
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2, colorScheme: 'light', reducedMotion: 'reduce',
  })
  mkdirSync(OUT, { recursive: true })
  for (const [name, route] of SHOTS) {
    const page = await context.newPage()
    await page.clock.setFixedTime(new Date(`${TODAY}T12:00:00+05:30`))
    await page.goto(`${server.url}/#${route}`)
    await page.waitForLoadState('networkidle')
    await page.evaluate(() => document.fonts.ready)
    await page.waitForTimeout(600)
    await page.screenshot({ path: path.join(OUT, `${name}.png`) })
    console.log(name, page.url().split('#')[1])
    await page.close()
  }
} finally {
  await browser?.close()
  if (server) await killTree(server.child)
  await stub.close()
  rmSync(dataDir, { recursive: true, force: true })
}
