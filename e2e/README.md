# End-to-end journeys

Playwright specs that drive the real app in a real browser.
Each test boots its own instance of the app on a free port with a fresh data folder, so tests share nothing and run in parallel.
This folder is not part of the wheel or the sdist.

## Run it

```
cd e2e
npm ci
npx playwright install chromium
npm test
```

Run one journey with `npx playwright test J2`, or one test with `npx playwright test -g "Kept is one figure"`.
Pass `--headed` or `--ui` to watch it.
`npm run lint` checks the journeys with ESLint and allows no warnings.

## Two server modes

`FC_E2E_SERVER` picks how the app is started for each test.

- `source` (the default): `uv run python -m finance_copilot` from the repository root.
  It serves `ui/dist`, so build the UI first with `cd ui && npm ci && npm run build`.
- `wheel` (CI and the Release workflow): the wheel is installed once into a fresh environment, then each test runs `finance-copilot --data-dir <tmp> --port <port> --no-browser` from it.
  Set `FC_E2E_WHEEL` to the wheel, or to a folder that holds exactly one: `uv build`, then `FC_E2E_SERVER=wheel FC_E2E_WHEEL=dist npm test`.
  This catches packaging faults that a source run hides.

The fixtures start process groups, so they need macOS or Linux.

## What every test gets

- A fresh data folder, deleted afterwards.
- The date pinned to 2026-11-15.
  The server reads `FC_TODAY` (see `finance_copilot/clock.py`) and the browser clock is fixed to the same day.
  The demo ledger is anchored to "today", so this keeps its shape the same on every run.
- A model stub (`stub-model.js`) standing in for Ollama, with scripted chat answers and hashed-trigram embeddings.
  Put `test.use({ modelMode: 'none' })` in a spec to turn both providers off instead.
- An environment built from an allow-list (PATH, HOME, uv's own settings), not copied from the shell, with every setting that changes behaviour set explicitly.
  `FC_IGNORE_DOTENV=1` keeps a checkout's own `.env` out of source runs.
- A failure on any console error, page error, failed request, or HTTP response of 400 or more, unless the test lists it with `tolerate(urlPattern, status)`.
- A viewport of the project's width: `desktop-1440` (1440 x 900), `tablet-768` (768 x 1024) and `phone-390` (390 x 844, a touch screen).
  Every journey runs in all three, so a journey that leans on the desktop layout opens the drawer menu or the filter sheet itself (`goTo` and `withFilters` in `lib/ui.js`).
  Run one width with `npx playwright test --project=phone-390`.
  Screenshots and traces are kept for failures only.

Assert on roles, labels and visible text.
Do not assert on CSS classes, colours or pixels.
Do not add screenshot baselines.

## Expected failures

A journey that fails on today's code is written anyway and marked with `expectedFailure('R1 item 2: why')`, which calls `test.fail()`.
CI stays green while the bug exists.
When the fix lands the test starts to pass, Playwright reports that as a failure, and the fix's pull request deletes the `expectedFailure` line.

Console and network problems fail the run even inside an expected-failure test: the fixture attaches them and `hygiene-reporter.js` fails the run.

Run with `E2E_SHOW_FAILURES=1` to skip the marker and see the real failure message.
Use it to check that a test fails for the reason it states.

An expected-failure test has to fail by assertion, not by timeout, because a timed-out test never counts as an expected failure.
The config sets a 10 second action timeout for this reason.

## The upgrade journey (J15)

J15 opens a ledger made by the previous published release in the release being built.
It is not a Playwright test: it starts two builds one after the other on one data folder, so it is a script.

```
uv build
cd e2e && npm run upgrade
```

It needs network access to PyPI.
`FC_E2E_WHEEL` picks the wheel and defaults to `../dist`.

1. It makes four ledgers, one after the other, each on the previous release as a user runs it (`uvx --from finance-copilot==<from> finance-copilot --data-dir <tmp> ...`, on 2026-11-15, the day the journeys pin).
   `FC_UPGRADE_LEDGER=statements`, `=sample`, `=closed` or `=bin` runs one of them.
   - **statements** (the first, and the one that matters most): no sample data, because the release refuses to mix it with a statement.
     The journey adds five PDFs through the upload route, in three accounts: October and November of one, then the file that overlaps both and brings only the three payments they lack, then a pair of transfers between two more accounts.
     It waits for the server to sort each file, then does what a person does by hand through the routes the screens use: confirms one answer, relabels another, types a merchant on a third, labels a payment that had none, sets one aside, names one payment, writes a note on another, names a payee, names an account, adds a person, a rule and a group member.
   - **sample**: the previous release's demo ledger, seeded by `upgrade/seed-previous.py` (that release's own seeder, called with the pinned day, because the demo route reads the real date), and then a relabel, an answer and a skip in Teach Me, a named account, a person, a rule and a group member.
   - **closed**: the statements ledger with October finished, closed, reopened and closed again (`upgrade/closed-month.js`).
     The month holds one of everything the lock protects: payments, labels, a pair of transfers and a group member.
     It is made on the release `closedFrom` names in `expected-changes.json`, while the previous stable release cannot close a month.
     That release comes from PyPI when it is there, and is otherwise built from its commit (`upgrade/previous.js`), with a placeholder for the interface because only its API is used.
     Remove `closedFrom` once `from` is a release that can close a month.
   - **bin**: the statements ledger, then the statement on one side of the transfers deleted, on the release `binFrom` names (the last one before the list of changes, which has the statement bin).
     After the upgrade has been compared, the delete is undone from the list of changes, and the whole ledger must be the one read before the delete.
     Remove `binFrom` once `from` is a release that has the statement bin.
   The journey stops if the demo has no payment dated the seeding day, or if the statements ledger has too few payments of the kind it needs.
2. It records stored facts (`lib/snapshot.js` `storedFacts`, plus what `upgrade/db.js` reads from the SQLite file: the annotation category ids and snooze times that migrations 035 and 036 rewrite, the statement bin and the list of changes, and the schema itself, meaning which migrations ran, the tables and columns they add and the start count of each sorting job) and derived figures (`derivedFigures`: In, Out, Invested, Kept, the breakdown, the recurring totals, the people panel, per month).
   Both take the release as an argument, because the old and new API differ; each release's payload is mapped to one neutral shape in `lib/snapshot.js`.
3. It stops that release, starts the wheel on the same folder, and records both again.
   The wheel is installed once and opens every ledger.
4. Every difference must be explained by an entry in `upgrade/expected-changes.json` for this version, with its reason.
   An entry that matches nothing is also a failure (a stale entry would hide the day the change comes back).
   The ledger is the same on every run, so every entry either happens or is stale: none is `optional`.
   The same list goes into `CHANGELOG.md` under "Figures that change in this release".

An entry has a `scope` (`stored` or `derived`), a `path` pattern or a list of them (`*` is one key, `**` is anything; `{firstMonth}` and `{lastMonth}` are the first and last month of the ledger (the last is the one its newest statement stops in the middle of), and the ids of the planted rows have their own names), optional `kinds` (`added`, `removed`, `changed`), optional `from` and `to` values, optional `appends` (a regular expression for the text a changed string gained at its end), and a `reason` written for the person reading the changelog.
Pin `from` and `to` wherever the values are fixed, and scope a path to the rows or months it explains (`demo_*` rows, the first month): a loose entry lets a regression through.
`upgrade/invariants.js` holds what paths cannot say: the new value in relation to the old one (an id names its label, unsorted never shrinks, the headline equals Kept).
`upgrade/compare.test.js` damages a good upgrade in one way at a time and checks the comparison fails each time, so an entry that gets looser breaks a test.
It does so on a ledger of the old shape with the long list of 0.3.0, and on a small ledger of statements in the 0.3.0 shape (a payee name, a note, a statement or account balance, a payment the overlap should not add, a migration nobody declared, a fact wrong in itself in the ledger before and after).
Snapshots and a report go to `test-results/upgrade/<ledger>/`.

J15 does not depend on the day it runs.
The ledger is made on the fixed day above, and the release under test opens it on `FC_TODAY`, which is the same day unless `FC_UPGRADE_TODAY=YYYY-MM-DD` says when the user upgrades (it must not be before the ledger's day).
The verdict and the report are the same on the 15th, the 30th, the 1st, a 31-day month's last day, a February and a leap day, because every month the figures name is the ledger's own and none is the month of the run.
Run it on another day to check that: `FC_UPGRADE_TODAY=2027-02-28 npm run upgrade`.

For a new release, set `version` and `from` at the top of `expected-changes.json` and review every entry: the file describes one release.
A ledger that already has accounts (made by 0.3.0 or later) is held to the checks that read the upgraded ledger by itself (`checkFigureInvariants` and `checkLedgerInvariants`: an account's balance is its latest statement's, a group member shows its payment, a category id names its label, the upgrade closes nothing and every lock trigger exists, the bin is left alone and the list of changes starts with exactly the statements in it, a person's balance is the sum of their groups, the spending pace ends at Went out and has a previous line only with a comparison, the kept trend row of a month equals its Kept), because a fact that comes through unchanged can still be wrong in itself.
A month the user closed is held to more, whatever the file declares: it is still closed, with the same date, saved summary and history; it says changed what that summary kept, or nothing when it was closed before that was kept; it has the figures it was closed with; and it is still locked.
The lock is tried, not read off the trigger names: the app is asked to relabel, unpair, ungroup and delete, and `upgrade/db.js` tries each kind of write on a copy of the database.
The checks about what migrations 027 to 045 did (`checkInvariants`) run only when the old ledger has not had them.
Every ledger is built on the old release's API, so nothing is planted for a migration to repair: a release that adds a migration declares what it adds (a new table is pinned to its row count after the upgrade) and extends the invariants.
An entry that describes one ledger only (a value pinned to a person of the sample data) says `"ledger": "sample"`, or a list such as `["statements", "sample"]`.
An entry with no `ledger` has to happen on all four.
`upgrade/expected-0.3.0.json` is the list of the 0.1.2 to 0.3.0 release, kept as a fixture for `compare.test.js`, so the comparison keeps being tested against a long list.
A release candidate (`0.3.0rc1`) runs the file of the release it leads to (`0.3.0`): the journey compares base versions, and still checks that the server reports the wheel's exact version.
`npm run test:lib` unit-tests the comparison and the damage it must catch, and the helper that keeps a Mac awake during a run.
J15 runs in the Release workflow, between the build and the publish, and not on every push, because it depends on PyPI.

## Layout

- `journeys/J<n>-<slug>.spec.js`: one file per journey.
- `fixtures.js`: the app, stub, clock and hygiene fixtures, plus `expectedFailure`.
- `stub-model.js`: the model stub.
- `lib/ui.js`: reading figures off the screen, and `open(page, route)`, which waits for that route's own landmark.
  A new route needs an entry in `ARRIVED`.
- `lib/snapshot.js`: `storedFacts(api)`, whole stored rows minus a short deny-list of volatile fields, used by J8 and by the upgrade journey.
  `derivedFigures(api)` records the per-month figures the app computes, for the upgrade journey.
  Both take `{ version }` for a release whose API differs.
- `lib/server.js`: starting and stopping the app as a child process, and the API client. Shared by `fixtures.js` and `upgrade/run.js`.
- `upgrade/`: J15. `run.js` is the journey, `diff.js` compares snapshots and holds them against `expected-changes.json`, `compare.js` is the whole comparison, `invariants.js` the checks beside the list, `db.js` reads the facts the API does not show (the stored columns, the schema and the lock), `previous.js` gets the old release, `closed-month.js` closes a month and tries to change it, `version.js` maps a release candidate to its release.
- `lib/statement.js`: the fixture statement and categorisation helpers.
