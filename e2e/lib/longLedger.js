// A year of invented statements, for screens that need months to compare: Money Map's trends,
// and any journey or picture that wants more history than the demo's four months.
//
// It goes in the way a person's statements do, one CSV per month through the upload, and each
// payee is then categorised through the same answer Check gives. So nothing here knows how the
// app stores anything.
//
// With the app's day at TODAY (2026-11-15) the months run from November 2025 to November 2026:
//   - May 2026 has no statement, so it is a gap;
//   - November 2026 is 1 to 14, so it is unfinished;
//   - Food & Dining climbs in August to October;
//   - October also has a trip and a large purchase, so it stands out;
//   - rent, internet, a streaming plan and a fund instalment repeat every month.
// `months` takes fewer, ending at the same month: longLedger({ months: 3 }) is two whole months
// and the unfinished one.
//
// Against a running app (use a throwaway data folder):
//   node lib/longLedger.js http://127.0.0.1:48820 [months] [today]
import { pathToFileURL } from 'node:url'
import { makeApi, TODAY } from './server.js'

const PAYEES = {
  salary: { narration: 'NEFT/ACME LABS PVT LTD/SALARY', merchant: 'Acme Labs', category: 'Income', credit: true },
  rent: { narration: 'UPI/OAK RENTALS', merchant: 'Oak Rentals', category: 'Housing' },
  internet: { narration: 'UPI/FIBRE NET', merchant: 'Fibre Net', category: 'Bills & Utilities' },
  power: { narration: 'UPI/CITY POWER', merchant: 'City Power', category: 'Bills & Utilities' },
  stream: { narration: 'UPI/STREAMLY', merchant: 'Streamly', category: 'Entertainment' },
  fund: { narration: 'UPI/EXAMPLE INDEX FUND', merchant: 'Example Index Fund', category: 'Investments' },
  grocer: { narration: 'UPI/GREEN MARKET', merchant: 'Green Market', category: 'Food & Dining' },
  noodles: { narration: 'UPI/NOODLE HOUSE', merchant: 'Noodle House', category: 'Food & Dining' },
  metro: { narration: 'UPI/CITY METRO', merchant: 'City Metro', category: 'Transport' },
  clothes: { narration: 'POS/NORTHLINE CLOTHING', merchant: 'Northline Clothing', category: 'Shopping' },
  air: { narration: 'UPI/BLUE SKY AIR', merchant: 'Blue Sky Air', category: 'Travel' },
}

// Per month, oldest first (13 of them): what the noodle shop, the clothes shop and power took.
const NOODLES = [1900, 2100, 2000, 2200, 2100, 2000, 2300, 2100, 2200, 3900, 4600, 5400, 900]
const CLOTHES = [1500, 0, 900, 2400, 700, 1600, 0, 1100, 2000, 800, 1200, 9200, 0]
const POWER = [1420, 1380, 1290, 1340, 1510, 1780, 1820, 1690, 1550, 1480, 1400, 1450, 640]
const GAP = 6 // May 2026, counted from the first of the thirteen
const UNUSUAL = 11 // October 2026

const two = (n) => String(n).padStart(2, '0')
const money = (n) => (n ? `"${n.toLocaleString('en-US', { minimumFractionDigits: 2 })}"` : '')

/** The payments of one month as [day, payee, amount], in date order. */
function payments(i) {
  // Shopping at the grocer and riding the metro differ each month, so neither reads as a bill.
  const vary = (i * 37) % 90
  const rows = [
    [1, 'salary', 90000], [2, 'rent', 22000], [3, 'fund', 5000], [4, 'internet', 799], [6, 'stream', 649],
    [7, 'grocer', 2600 + vary], [8, 'noodles', Math.round(NOODLES[i] / 2)], [9, 'metro', 600 + vary], [10, 'power', POWER[i]],
    [12, 'noodles', NOODLES[i] - Math.round(NOODLES[i] / 2)], [13, 'metro', 450 + i * 3], [21, 'grocer', 2400 - vary], [23, 'metro', 500 - i * 4],
  ]
  if (CLOTHES[i]) rows.push([15, 'clothes', CLOTHES[i]])
  if (i === UNUSUAL) rows.push([18, 'air', 3200])
  return rows.sort((a, b) => a[0] - b[0])
}

/** The statements, oldest first: { month, name, csv }. */
export function longLedger({ months = 13, today = TODAY } = {}) {
  const [year, month, day] = today.split('-').map(Number)
  let balance = 150000
  let ref = 700000000
  const out = []
  for (let i = 13 - months; i < 13; i++) {
    const first = new Date(Date.UTC(year, month - 1 - (12 - i), 1))
    const [y, m] = [first.getUTCFullYear(), first.getUTCMonth() + 1]
    const current = i === 12
    const last = current ? day - 1 : new Date(Date.UTC(y, m, 0)).getUTCDate()
    if (i === GAP) continue
    const lines = payments(i)
      .filter(([d]) => d <= last)
      .map(([d, key, amount]) => {
        const { narration, credit } = PAYEES[key]
        balance += credit ? amount : -amount
        ref += 1
        return `${two(d)}/${two(m)}/${y},${narration}/${ref},${money(credit ? 0 : amount)},${money(credit ? amount : 0)},${money(balance)}`
      })
    out.push({
      month: `${y}-${two(m)}`,
      name: `year-${y}-${two(m)}.csv`,
      csv: [
        'Example Bank - Statement of Account (fictional test data)',
        'Account Number,XXXX4417',
        `Statement Period,01/${two(m)}/${y} - ${two(last)}/${two(m)}/${y}`,
        '',
        'Date,Narration,Withdrawal Amt.,Deposit Amt.,Balance',
        ...lines,
        '',
      ].join('\n'),
    })
  }
  return out
}

/** Add the statements to the app behind `api` (server.js's makeApi) and categorise every payee. */
export async function loadLongLedger(api, options) {
  const statements = longLedger(options)
  // The first file asks which account it is; the ones after it are recognised.
  for (const [i, { name, csv }] of statements.entries()) {
    const account = i === 0 ? { new_account_name: 'Everyday account' } : {}
    await api.upload('/statements/upload', name, Buffer.from(csv), 'text/csv', account)
  }
  const rows = await api.get('/transactions?limit=1000')
  for (const { narration, merchant, category } of Object.values(PAYEES)) {
    const ids = rows.filter((r) => r.raw_description.startsWith(`${narration}/`)).map((r) => r.id)
    if (ids.length) await api.post('/annotations/bulk-label', { transaction_ids: ids, label: { category, merchant } })
  }
  return { months: statements.map((s) => s.month), transactions: rows.length }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [url, months, today] = process.argv.slice(2)
  if (!url) throw new Error('usage: node lib/longLedger.js <app url> [months] [today]')
  console.log(await loadLongLedger(makeApi(url), { months: months ? Number(months) : undefined, today }))
}
