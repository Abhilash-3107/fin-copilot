# Developing Unomic

How the project is put together and how to run it from source.
For how to send a change, see [CONTRIBUTING.md](../CONTRIBUTING.md).

The product is called Unomic.
The package, the command, the repository and the data folder still carry its original name, Finance Copilot.

- [Run it from source](#run-it-from-source)
- [How a transaction gets its category](#how-a-transaction-gets-its-category)
- [Reading bank statements](#reading-bank-statements)
- [Sample data](#sample-data)
- [Tech stack](#tech-stack)
- [Project structure](#project-structure)
- [Testing](#testing)

## Run it from source

```bash
git clone https://github.com/Abhilash-3107/fin-copilot.git
cd fin-copilot
uv sync
(cd ui && npm ci && npm run build)
uv run python -m finance_copilot
```

Then open http://localhost:8000.
A checkout keeps its ledger in its own `data/` folder, apart from an installed copy's.

### What you need

- [uv](https://docs.astral.sh/uv/)
- Python 3.10+
- Node.js 20+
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

## How a transaction gets its category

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

See [`docs/annotation-pipeline.md`](annotation-pipeline.md) for the full Mermaid flowchart.

## Reading bank statements

Uploads are auto-detected by the parser registry (`finance_copilot/parsers/registry.py`):

1. **Dedicated parsers** (currently Kotak) are tried first.
2. The **generic parser** (`finance_copilot/parsers/generic.py`) handles everything else: it
   reads the table twice, from its ruled lines and from where its words sit on the page
   (`finance_copilot/parsers/layout.py`), and keeps the reading more balances agree with. It infers which columns are date / description /
   debit / credit / balance from the header row, and then **verifies every row
   arithmetically against the running balance** (`balance[i] == balance[i-1] ± amount`).
   It only claims a statement when at least 80% of those checks pass; other
   layouts are rejected with an error. A statement that is accepted with some steps
   that do not add up says how many when it is added.

Pages before the table (a cover, an advertisement) are skipped, and the bank, account and
period come from the page the table starts on.
`scripts/make_layout_statements.py` draws one fictional statement for each style we know of;
when a bank's layout fails, add its style there first.

Limitations of the generic parser: it needs a text-native PDF (no scans/OCR), a
tabular layout with a header row, and a running-balance column (so most savings
account statements work; credit-card statements generally won't yet).

### Adding a Dedicated Bank Parser

Only needed when the generic parser can't handle a bank's layout:

1. Create a new file under `finance_copilot/parsers/banks/` (e.g., `sbi.py`)
2. Subclass `StatementParser` from `finance_copilot/parsers/base.py`
3. Implement the `parse()` method to extract transactions from the PDF
4. Register it in `finance_copilot/parsers/registry.py` **before** `GenericStatementParser`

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

## Tech stack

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

## Project structure

```
finance_copilot/
├── api/routes/          # FastAPI endpoints (statements, transactions, annotations, months, chat, ...)
├── actions/             # What an assistant can read and ask to change, one definition for Solon and MCP
├── assistant/           # The MCP endpoint other assistant apps connect to
├── changes/             # Every edit as a change that can be approved and undone
├── chat/                # Solon: conversations, providers, the 24-question model check
├── db/
│   ├── migrations/      # Versioned SQL migrations (applied once, tracked in schema_migrations)
│   └── queries/         # SQL query builders
├── models/              # Pydantic schemas
├── parsers/
│   └── banks/           # Bank-specific PDF parsers (kotak.py)
├── pipeline/            # Annotation engine (rules, embed, annotate, llm, calibration)
├── prompts/             # Every prompt, listed in docs/ai-reference.md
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

## Testing

```bash
uv run pytest finance_copilot/tests/
```

[CONTRIBUTING.md](../CONTRIBUTING.md) lists every check CI runs, and [e2e/README.md](../e2e/README.md) covers the browser journeys.
