# Unomic

**Good order for your money.**

Most of us couldn't say where last month went.
Unomic reads your bank statements, puts every transaction in a category and shows you the habits behind them.
It runs on your own computer, and what you change is up to you.

![October in Unomic: what was spent in each category, what came in, was saved and left](https://raw.githubusercontent.com/Abhilash-3107/fin-copilot/main/docs/screenshots/this-month.png)

```bash
uvx finance-copilot
```

That one line installs the app, starts it and opens it in your browser.
Click "Try it with sample data" to look around first, or add a statement of your own.

> You need [uv](https://docs.astral.sh/uv/getting-started/installation/), which is one command to install and needs no Python.
> `pipx run finance-copilot` works too.
> The first run takes a minute while it downloads.
>
> On Python 3.15 the built-in matching of similar transactions is off, because what it runs on has no 3.15 build yet.
> `uvx --python 3.14 finance-copilot` has everything.

Unomic was called Finance Copilot until December 2026.
The command, the package and the data folder keep that name for now, so nothing you have moves.

## What it does

### Sorts your statements for you

Add a PDF, CSV or Excel file from your bank.
Unomic checks each row against the running balance, then gives each transaction a category.
It asks only about the ones it isn't sure of, and it learns from your answers.

![Transactions to check, each with a suggested category and a Yes button](https://raw.githubusercontent.com/Abhilash-3107/fin-copilot/main/docs/screenshots/check.png)

### Shows where the money goes

Money Map looks at a whole year: what keeps rising, which month stood out, and what repeats every month.

![Money Map: spending for twelve months, with three findings above the chart](https://raw.githubusercontent.com/Abhilash-3107/fin-copilot/main/docs/screenshots/money-map.png)

### Answers your questions

Solon is your AI for money questions.
Ask in your own words, or ask for a change and approve it before anything happens.
Solon needs an AI model that passes a check first: see [Ask Solon](#ask-solon).

![Ask Solon, with a message box and four example questions](https://raw.githubusercontent.com/Abhilash-3107/fin-copilot/main/docs/screenshots/ask-solon.png)

### Keeps your data with you

Your ledger is one file on your computer.
There is no account to make, and AI is optional: Unomic sorts statements with rules and your own history when it is off.
If you choose an online AI model or connect an assistant app, what they need to read is sent to the company that runs them.

## Why "Unomic"

Say it "yoo-NOM-ik".
It comes from *eunomia*, Greek for good order, and shares a root with "economy".
Solon was the Athenian statesman who wrote a poem in praise of *eunomia*, and is remembered for relieving his city of debt.

## Everything in it

- **Local-first** - one SQLite file on your machine; AI runs through Ollama, a built-in local model, or an OpenAI-compatible endpoint you choose
- **Multi-stage annotation pipeline** - Your rules > built-in rules > learned merchants > RAG Direct > RAG Prompted > Plain LLM, with graceful fallbacks
- **Your own rules** - Settings > Payees and rules: a word or phrase and a category, with a live preview of what it matches before you save
- **Human-in-the-loop** - Every transaction that still needs an answer lands in one fast review queue (Check): guesses the AI was unsure about, transactions it could not categorise, and transactions never categorised at all, such as when AI is off
- **Bank statement parsing** - Dedicated Kotak parser plus a generic parser that handles most banks' tabular statement PDFs, with every row verified against the running balance; UPI metadata extracted automatically
- **Spreadsheet statements** - CSV, XLSX and XLS exports from any bank go through the same row check and de-duplication; a layout it does not recognise is asked about once and remembered
- **Vector similarity search** - sqlite-vec powers few-shot retrieval for better categorization over time
- **This month** - What came in, what was spent, saved and left, and the one thing worth doing next. Once a month is over, has its statements and every transaction has a category, you can close it: the month is kept as a summary you can print, and its transactions are locked until you reopen it. It also says what changed since the last close: a new price, a new or missed repeating payment, a transaction that may have been paid twice, and bank fees
- **Money Map** - spending month by month over a year: what keeps rising, which month was unlike the others, what repeats every month (by card, direct debit, standing order, bank transfer or UPI), and the detail inside any month or category
- **Your year** - April to March or January to December on one page, with the totals to take to your tax papers and their transactions, to print or save as CSV
- **People and groups** - People holds each person with one balance, made of the groups they are in, and Groups is its second view
- **Ask Solon** - ask about your transactions in your own words, inside the app, and approve what it changes. It appears once your model has passed a check
- **Assistant apps** - Claude Code, Codex or Cursor can read your ledger and ask to change it, and you approve each change in the app. Off until you turn it on

## Ask Solon

Solon answers questions about your transactions inside the app, and can prepare changes that wait for your approval.

1. Choose a model in Settings > Categorising.
2. Go to Settings > Assistant and press "Check this model".
   The check asks 24 questions about made-up transactions, none of yours.
   It passes at 21 right with no serious mistake, and an online provider charges a small amount for it.
3. Once it passes, "Ask Solon" appears in the app.

Today GPT-6 Luna passes, with 24 of 24 on 27 December 2026.
Qwen 3.5 4B on your own computer did not pass on the Mac we tested: through Ollama it had 21 of 24, with one serious mistake.
So with a model on your computer, the check will probably not pass for you today.

With an online model, the app asks you before the first question.
It is then sent your question as you type it, and what it looks up to answer: your accounts with their bank and the dates your statements cover, your categories, groups and rules, people with their UPI address and relationship, and transactions with their names, dates, notes, tags and bank descriptions.
Amounts are replaced with placeholders and filled in on your computer, unless you turn that off.
Counts, dates and the share of your income you kept are not.
A provider that tried could still work some amounts out.
It is not sent your statement files or your whole ledger.
With a model on your computer, nothing leaves it.

Every change waits for you, unless you chose "Always allow" for it.
"Always allow" is for one kind of change, for one payee, person, group or rule.
"Only answers", in Settings > Assistant, keeps Solon from changing anything.
With developer mode on, a button in the message box shows how many tokens an answer used, which tools ran and what was sent to the model.
Every prompt and tool is listed in [docs/ai-reference.md](https://github.com/Abhilash-3107/fin-copilot/blob/main/docs/ai-reference.md).

## Use it from Claude Code, Codex or Cursor

An assistant app on your computer can answer questions from your ledger, and ask to change it.
It connects over MCP, to the app you are running.

1. Start Unomic and open it on the same computer, at `127.0.0.1` or `localhost`.
2. Go to Settings > Assistant.
   Choose "Read", or "Read and change".
3. Copy the setup for your app from that page.
   The token in it is shown only once.
4. Keep Unomic running while you use it.

If your app says the connection failed, check that the token is the newest one.
Codex says the server is "not logged in" and suggests `codex mcp login`.
That command does not help here: copy the setup from Settings > Assistant again, with a new token.

Claude Code and Codex were tried with these setups.
The Cursor setup follows Cursor's documentation and has not been tried.

With "Read and change", an assistant can ask for changes, and each waits for you in Unomic.
You see it before and after, and approve or decline it.
Approving works in the app opened at `localhost` or an IP address, or with the API token.
"Always allow" skips the question for one kind of small change, for the one payee, person, group or rule you approved.
You can remove it in Settings > Assistant.
The app may then categorise similar transactions of other payees again, as it does after your own changes.

What an assistant reads goes to the company that runs its model.
That includes names, notes, amounts and bank descriptions.

Limits:

- Only programs on the same computer can connect.
  A copy of the app opened over a network gives no address and no token.
- An assistant cannot approve or undo anything, see your AI provider's key, or read or write a backup file.
- One change holds at most 500 transactions.
  At most 20 changes can wait at once, and each lapses after a day.
- Approval covers what comes through this connection.
  An assistant that can run commands on your computer could change your files without asking.
- The sample demo on the web does not connect to assistants.

## How the Pipeline Works

When you trigger auto-annotation, each transaction flows through four stages. The first match wins:

```
Transaction
    |
    v
[Stage 1: Rules]          - Your own rules first, then known-person match (UPI handle
    |  confidence: 0.95       from people table), merchant keywords & UPI notes
    |                         (~70 built-in rules), then learned merchant rules
    |  no match? ↓
    v
[Stage 2: RAG Direct]     - Find top-5 similar annotated transactions via embeddings
    |  confidence: dynamic    If best match similarity >= 0.92 and donor is trusted,
    |                         copy annotation (cosine × agreement × margin factors)
    |  no match? ↓
    v
[Stage 3: RAG Prompted]   - Few-shot LLM call with retrieved examples as context
    |  confidence: dynamic    llm_conf × calibrated dampening (base 0.92, adapts with feedback)
    |  no match? ↓
    v
[Stage 4: Plain LLM]      - Cold LLM call without examples
    |  confidence: dynamic    llm_conf × calibrated dampening (base 0.85, adapts with feedback)
    v
 Annotation saved → below threshold (0.85), or Uncategorized? → Check
```

Confidence dampening for Stages 3 and 4 uses Bayesian calibration, starting from static base values but dynamically adjusting per `(source, category)` as human feedback (confirmations, corrections) accumulates.

See [`docs/annotation-pipeline.md`](https://github.com/Abhilash-3107/fin-copilot/blob/main/docs/annotation-pipeline.md) for the full Mermaid flowchart.

## Tech Stack

| Layer | Technology |
|-------|-----------|
| Backend | FastAPI (async Python), Pydantic v2 |
| Frontend | React 18, React Router, Vite |
| Styling | Tailwind CSS, Lucide React icons, Instrument Sans typeface (self-hosted) |
| Database | SQLite + sqlite-vec (vectors in the same DB file) |
| LLM | Ollama (qwen3.5:4b), any OpenAI-compatible API, or a built-in local model via llama.cpp (`finance-copilot[local-llm]`) |
| Embeddings | Ollama (nomic-embed-text) or built-in fastembed (BAAI/bge-small-en-v1.5) |
| PDF Parsing | pdfplumber |
| Spreadsheets | csv (standard library), openpyxl (XLSX), xlrd (XLS) |
| Charts | Chart.js + react-chartjs-2 |
| CLI | Typer + Rich (`version`) |
| IDs | ULID (sortable, unique) |

## Developing

### Prerequisites

- Python 3.10+
- Node.js 18+
- [Ollama](https://ollama.com) (optional, for the default AI setup)

To use Ollama, pull the default models:

```bash
ollama pull qwen3.5:4b
ollama pull nomic-embed-text
```

### Backend

```bash
# Install dependencies (creates .venv from pyproject.toml + uv.lock)
uv sync

# Start the API server (runs migrations automatically on startup)
# Binds to 127.0.0.1 by default - loopback only, so your statements are not
# exposed on the network. Set RELOAD=1 for auto-reload during development.
RELOAD=1 uv run python -m finance_copilot
```

> The server binds to `127.0.0.1` by default and needs no login there.
> To expose it on your LAN, set `HOST=0.0.0.0` (you will get a startup warning) and set `API_TOKEN` to a shared secret: every API request must then carry it, and the app asks for it once in the browser.
> Without a token the app answers only at `localhost`, an IP address, a name without a dot or a name ending in `.local`, so set one to serve it under a domain name, and have any proxy pass the `Host` header on unchanged.
> `PORT` defaults to `8000`.

### Frontend

```bash
cd ui
npm install
npm run dev      # Dev server at http://localhost:5173 (proxies API to :8000)
npm run build    # Production build → ui/dist/ (served by FastAPI)
```

### Environment Variables

Create a `.env` file in the project root:

```env
OLLAMA_URL=http://localhost:11434
OLLAMA_MODEL=qwen3.5:4b
OLLAMA_EMBEDDING_MODEL=nomic-embed-text
CONFIDENCE_THRESHOLD=0.85
# Seconds the AI model may take to answer one request (default 60). Raise it on
# a slow machine if categorization reports that the model timed out.
LLM_TIMEOUT_S=60
```

For password-protected statement PDFs, enter the password in the upload form: it is sent with the upload request, not stored.

All values have sensible defaults in `finance_copilot/config.py`, so the `.env` file is optional unless you need to override them.
Only a source checkout reads this file, from the repo root.
The installed app (`uvx finance-copilot`) ignores any `.env` and takes overrides from real environment variables instead.

## Project Structure

```
finance_copilot/
├── api/routes/          # FastAPI endpoints (statements, transactions, annotations, ...)
├── db/
│   ├── migrations/      # Versioned SQL migrations (applied once, tracked in schema_migrations)
│   └── queries/         # SQL query builders
├── models/              # Pydantic schemas
├── parsers/
│   └── banks/           # Bank-specific PDF parsers (kotak.py)
├── pipeline/            # Annotation engine (rules, embed, annotate, llm, calibration)
├── config.py            # All settings (Pydantic BaseSettings, reads .env)
├── cli.py               # Typer CLI (version)
└── main.py              # FastAPI app entry point

ui/
├── src/
│   ├── pages/           # Month (This month), MoneyMap, MonthSummary, ReviewQueue (Check), Transactions, Upload (Statements), People, Groups, Settings
│   ├── components/      # AnnotationPanel, CategoryPicker, TransactionTable, TagInput, ...
│   ├── contexts/        # StatementContext, ToastContext
│   └── lib/api.js       # HTTP client wrapper
└── vite.config.js

data/                    # SQLite database (gitignored)
docs/                    # Pipeline documentation
```

## Your Data

Everything lives in one SQLite file, `finance.db`, in the app's data folder:
`~/Library/Application Support/FinanceCopilot` on macOS, `%LOCALAPPDATA%\FinanceCopilot` on Windows, and `~/.local/share/FinanceCopilot` on Linux.
Pass `--data-dir` to keep it somewhere else.

Settings › Your data downloads a backup of everything.
The file leaves out your AI provider's API key, but it holds all your transactions, so share it only with someone you trust with them.
Restore from the same tab: the app checks the file, saves your current data as a restore point, then swaps the backup in.

A restore point is a full copy of the ledger, without the API key, in `restore-points/` next to `finance.db`.
The app saves one before it deletes a statement, or moves one with transactions the other account already has, and before it deletes all data (unless you delete the saved copies too), restores a backup, or clears or rebuilds what it uses to match payments.
It keeps the last ten and drops those older than 30 days, but always keeps at least three, so a copy of your data stays there after "Delete all data".
To remove them, tick "Also delete the saved copies" when you delete all data, or delete the `restore-points` folder yourself, and any `pre-restore-*.db` files next to `finance.db`, which older versions made and which can include your API key.
Over the API, `POST /api/data/delete-all` takes `{"delete_saved_copies": true}`.
A deleted statement also stays in the ledger file, and in backups taken from it, for 30 days so that it can be put back.
The list of changes keeps what a name, note or category was before you changed it for 12 months, there and in backups.
The same tab lists the restore points, and going back to one replaces your data with that copy after saving what you have now.
A backup or a restore point never holds the assistant access, its token or what is always allowed.

Your edits can be undone too.
The message after an edit offers Undo, and Settings › Changes lists your edits and deletions for 12 months.
An undo puts back what is still as that edit left it, and names anything it had to leave.

To restore by hand instead, quit the app, replace `finance.db` in the data folder with the backup file, and start it again.
Delete any `finance.db-wal` and `finance.db-shm` files next to it first, or SQLite may replay them over the restored file.

## Sample data

Click "Try it with sample data" on the empty first screen to explore with thirteen months of fictional transactions, people, and an expense group.
To build a separate database of sample data instead (it never touches your real ledger):

```bash
uv run python scripts/seed_demo_data.py          # writes data/demo.db
uv run python scripts/seed_demo_data.py --wipe    # remove the sample rows
```

The sample data includes:
- Pre-annotated transactions from all pipeline stages (rule, rag_direct, rag_prompted, llm, manual)
- Low-confidence annotations that appear in Check
- Transactions with no category yet, ready for Categorise again (until then they wait in Check too)
- Synthetic people for known-person matching, and a settled Goa trip group
- In the last full month, a price change, a new repeating payment, a possible double payment and a bank fee

After seeding, use Categorise again on the remaining transactions to see the whole process in action.

## Bank Statement Parsing

Uploads are auto-detected by the parser registry (`finance_copilot/parsers/registry.py`):

1. **Dedicated parsers** (currently Kotak) are tried first.
2. The **generic parser** (`finance_copilot/parsers/generic.py`) handles everything else: it
   extracts tables from the PDF, infers which columns are date / description /
   debit / credit / balance from the header row, and then **verifies every row
   arithmetically against the running balance** (`balance[i] == balance[i-1] ± amount`).
   It only claims a statement when ≥80% of those checks pass, so it cannot
   silently ingest wrong amounts; unsupported layouts are rejected with an error
   instead.

Limitations of the generic parser: it needs a text-native PDF (no scans/OCR), a
tabular layout with a header row, and a running-balance column (so most savings
account statements work; credit-card statements generally won't yet).

### Adding a Dedicated Bank Parser

Only needed when the generic parser can't handle a bank's layout:

1. Create a new file under `finance_copilot/parsers/banks/` (e.g., `sbi.py`)
2. Subclass `StatementParser` from `finance_copilot/parsers/base.py`
3. Implement the `parse()` method to extract transactions from the PDF
4. Register it in `finance_copilot/parsers/registry.py` **before** `GenericStatementParser`

## Testing

```bash
uv run pytest finance_copilot/tests/
```

## Contributing

Bug reports, bank parsers, and fixes are welcome.
See [CONTRIBUTING.md](https://github.com/Abhilash-3107/fin-copilot/blob/main/CONTRIBUTING.md) for setup and what a good PR looks like.
On your first pull request a bot asks you to sign the Contributor License Agreement; it takes one click and covers all your future PRs.

## License

Unomic is source-available under the [Functional Source License, Version 1.1, MIT Future License](https://github.com/Abhilash-3107/fin-copilot/blob/main/LICENSE) (FSL-1.1-MIT).
You can use it, self-host it, read and modify the code, and contribute back.
What you can't do is offer it, or something substantially similar built from it, as a commercial product or service.
Each release becomes available under the MIT license two years after it ships.

Versions 0.1.0 and 0.1.1 were published under the MIT license and remain so.

Copyright 2026 Abhilash Bora.
