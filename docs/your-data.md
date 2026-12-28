# Your data

What Unomic keeps, where it keeps it, and what is sent anywhere else.

## What leaves your computer

Unomic has no account, no server of its own and no analytics.
What is sent depends on what you turn on.

### With no AI, or with a model on your computer

Your transactions are not sent anywhere.
Rules, remembered payees and the matching of similar transactions all run on your computer, and so does a model run by the app or by Ollama at its usual address.
If you point Unomic at Ollama on another machine, transactions are sent to that machine.

The app does download things: itself from PyPI, and the built-in matching model the first time it is needed.
A built-in language model is downloaded only if you ask for it.

### With an online model for categorising

Settings > Categorising lets you use your own key with Claude, OpenAI or any OpenAI-compatible service.
The model is asked only about transactions that your rules, remembered payees and history could not place.
For each of those the provider is sent:

- its date, **amount** and direction, and its description and note
- your list of categories
- up to five similar transactions of yours, with the same details and the category and merchant each one has

Amounts are not hidden here.
The placeholders described below are for Solon only.

### With Solon on an online model

Solon asks before your first question.
The provider is then sent your question and what Solon looks up to answer it, with amounts replaced by placeholders unless you turn that off.
[Solon and other assistants](assistants.md#solon) lists exactly what that covers, and what a provider could still work out.

### With Claude Code, Codex or Cursor connected

What the assistant reads goes to the company that runs its model, amounts included.
The connection is off until you turn it on in Settings > Assistant.

What any provider keeps, and for how long, is between you and them.

## Who can reach the app

It listens on `127.0.0.1`, so other computers cannot open it unless you choose to expose it.
[Run it from source](development.md#backend) says how to do that with a token.
The ledger file is not encrypted by Unomic: anyone who can read your user account's files can read it, so rely on your computer's login and disk encryption.

## Where it is kept, backups and undo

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
