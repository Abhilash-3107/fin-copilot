import { defineConfig, devices } from '@playwright/test'

export default defineConfig({
  testDir: './journeys',
  globalSetup: './global-setup.js',
  globalTeardown: './global-teardown.js',
  // A committed test.only would silently skip the rest of the suite.
  forbidOnly: !!process.env.CI,
  // Every test boots its own app instance on its own port, so tests share nothing.
  fullyParallel: true,
  workers: process.env.CI ? 2 : '50%',
  retries: 0,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: [
    ['list'],
    ['./hygiene-reporter.js'],
    ...(process.env.CI ? [['html', { open: 'never' }]] : []),
  ],
  use: {
    ...devices['Desktop Chrome'],
    // Pinned so formatted dates and numbers do not depend on the machine.
    locale: 'en-IN',
    timezoneId: 'Asia/Kolkata',
    // An action that cannot proceed must fail as an assertion, not as a test
    // timeout: a timed-out test is never an expected failure.
    actionTimeout: 10_000,
    navigationTimeout: 30_000,
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure',
  },
  // Every journey runs at the three widths the app is designed for (guide section 5.2). A journey
  // that leans on the desktop layout is fixed in the journey (open the drawer below 1024), not
  // skipped. The phone is a touch screen, so the coarse-pointer rules (44px targets, no key hints)
  // are what the journeys meet there.
  projects: [
    { name: 'desktop-1440', use: { viewport: { width: 1440, height: 900 } } },
    { name: 'tablet-768', use: { viewport: { width: 768, height: 1024 } } },
    { name: 'phone-390', use: { viewport: { width: 390, height: 844 }, hasTouch: true } },
  ],
})
