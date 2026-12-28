# Unomic

**Good order for your money.**

Your bank statement already knows where the money went.
It's just written for the bank.

Unomic does the bookkeeping.
Give it a statement and it checks the sums, puts the transactions into categories and asks you about the ones it can't place.
It remembers what you answer, so the next statement starts from everything you've already told it.
After a few months it can show you the things a single statement never will, like what has been creeping up and what leaves your account whether you think about it or not.

It runs on your own computer and keeps everything in one file there.
There's no account to make, and AI is optional.

![October in Unomic: what was spent in each category, what came in, was saved and left](https://raw.githubusercontent.com/Abhilash-3107/fin-copilot/main/docs/screenshots/this-month.png)

## Try it

```bash
uvx finance-copilot
```

That one line installs the app, starts it and opens it in your browser.
Look around with the sample data first, or add a statement of your own.

You need [uv](https://docs.astral.sh/uv/getting-started/installation/), which is one command to install and needs no Python.
`pipx run finance-copilot` works too.
The first run takes a minute while it downloads.
If your newest Python is 3.15, use `uvx --python 3.14 finance-copilot`: the built-in matching of similar transactions can't run on 3.15 yet.

> **This page is ahead of the released version.**
> It describes 0.10, which is a release candidate.
> The command above installs 0.3.0, the last stable release, which still has the old name, Finance Copilot, and the old design, and doesn't have Solon, assistant apps, closing a month or undo for every edit.
> To use what you see here today, [run it from source](https://github.com/Abhilash-3107/fin-copilot/blob/main/docs/development.md#run-it-from-source).

## What it's like to use

### You add a file, and it does the filing

Drop in a PDF, CSV or Excel statement.
Unomic checks each row against the running balance and tells you if something doesn't add up.
Then it works through the transactions, and the ones it isn't sure about wait for you in Check, most with a suggestion you can accept in one click.

![Transactions to check, each with a suggested category and a Yes button](https://raw.githubusercontent.com/Abhilash-3107/fin-copilot/main/docs/screenshots/check.png)

### You answer once

Tell it that a payee is your landlord and it files that payee's later payments under rent, with no AI involved.
If you give the same payee different categories, it goes back to asking.
Everything it has remembered is listed in Settings, where you can remove any of it.
Payees are remembered this way for UPI payments today; for cards and bank transfers it goes by similar transactions you've already sorted.

### The months start to add up to something

Money Map looks across a year and says what stands out in plain figures: a category that keeps rising, a month unlike the others, the total that repeats every month.
When a month is finished you can close it, like a page in an account book.
Unomic keeps a summary, locks the transactions, and tells you what changed since the last one: a price that went up, a payment that didn't arrive, something you may have paid twice.

![Money Map: spending for twelve months, with three findings above the chart](https://raw.githubusercontent.com/Abhilash-3107/fin-copilot/main/docs/screenshots/money-map.png)

### You can just ask

Solon is the assistant inside Unomic.
Ask it which payments repeat, or how this month compares with the last one, and it looks the answer up in your ledger.
Ask it to tidy something and it prepares the change, shows you before and after, and waits for your approval.

Solon needs an AI model that passes a 24-question check first.
At the moment that means an online one: GPT-6 Luna passes, and the 4B model we tried on a Mac did not.
[More about Solon](https://github.com/Abhilash-3107/fin-copilot/blob/main/docs/assistants.md#solon)

### And the rest

- **People and groups**: who owes whom after a shared trip or dinner.
- **Your year**: April to March or January to December on one page, with the totals for your tax papers.
- **Your own rules**: a word and a category, with a preview of what it matches before you save.
- **Undo**: your edits and deletions are listed for 12 months, and can be undone.
- **Hide amounts**: Shift+P blurs every figure when someone is looking over your shoulder.
- **Assistant apps**: Claude Code, Codex or Cursor can read the ledger and ask to change it. [Off until you turn it on](https://github.com/Abhilash-3107/fin-copilot/blob/main/docs/assistants.md#claude-code-codex-or-cursor).

## What leaves your computer

That depends on what you switch on, so here it is in full.

| If you use | What is sent, and to whom |
|---|---|
| Rules, remembered payees and built-in matching | None of your transactions |
| An AI model on your computer | None of your transactions |
| An online model for categorising | For each transaction the earlier steps couldn't place: its date, **amount**, description and note, your categories, and up to five similar transactions of yours. Sent to the provider you chose |
| Solon with an online model | Your question and what Solon looks up to answer it, with amounts replaced by placeholders unless you turn that off. Sent to the same provider |
| Claude Code, Codex or Cursor | Whatever the assistant reads, amounts included. Sent to the company that runs its model |

Unomic has no analytics and no server of its own.
It does download itself, and a small matching model the first time it's needed.
The ledger file isn't encrypted by Unomic, so it is as safe as your computer's login and disk.

[Your data](https://github.com/Abhilash-3107/fin-copilot/blob/main/docs/your-data.md) has the details, along with where the file lives, backups, and what stays after you delete something.

## How it decides

The language model goes last.
Each transaction takes the first step that can place it:

1. **Rules**: yours, then the people you've added, then about 70 built in, then the payees it has remembered.
   What you've answered for a payee beats a built-in rule.
2. **Your history**: a very similar transaction you've already sorted.
3. **An AI model, shown similar transactions** from your own ledger as examples.
4. **An AI model on its own**, when nothing similar exists.

Every guess carries a confidence, and one below your limit waits in Check.
The AI's own confidence is marked down, and by how much is adjusted for each category from your corrections.
A past guess by a model is never copied as if it were your answer.
With AI off, steps 3 and 4 are skipped and those transactions come to you.

The [pipeline write-up](https://github.com/Abhilash-3107/fin-copilot/blob/main/docs/annotation-pipeline.md) has every threshold, and the [AI reference](https://github.com/Abhilash-3107/fin-copilot/blob/main/docs/ai-reference.md) lists every prompt and tool.

## Good to know before you start

Unomic is in beta.
It's built for one person on one computer.

- **Amounts are in Indian rupees.**
  There is no other currency yet, and the built-in rules know Indian shops and services best.
- **Statements need a running balance.**
  Most savings and current accounts have one.
  Scanned PDFs can't be read, and most credit card statements can't either.
- **There is no bank connection and no phone app.**
  You add statements yourself.
- **The first statement needs the most from you**, because it has no history to go by.

## Documentation

- [Solon and other assistants](https://github.com/Abhilash-3107/fin-copilot/blob/main/docs/assistants.md): setting them up, what they see, what they can't do
- [Your data](https://github.com/Abhilash-3107/fin-copilot/blob/main/docs/your-data.md): what is stored and sent, backups, undo
- [Developing](https://github.com/Abhilash-3107/fin-copilot/blob/main/docs/development.md): running from source, the pipeline, bank parsers, project structure
- [Changelog](https://github.com/Abhilash-3107/fin-copilot/blob/main/CHANGELOG.md)

Under the hood it's FastAPI and React over a single SQLite file, with sqlite-vec for finding similar transactions.

## Contributing

Bug reports, bank parsers and fixes are welcome.
If your bank's statement doesn't load, that is one of the most useful things you can report: describe the layout, and never attach a real statement.
[CONTRIBUTING.md](https://github.com/Abhilash-3107/fin-copilot/blob/main/CONTRIBUTING.md) has the setup, and the one-click contributor agreement a first pull request asks for.

## The name

Say it "yoo-NOM-ik".
It comes from *eunomia*, the Greek word for good order, and shares a root with "economy".
Solon was the Athenian lawmaker who wrote a poem in praise of it, and who is remembered for relieving his city of debt.

Until December 2026 Unomic was called Finance Copilot.
The command, the package and the data folder keep that name for now, so nothing you have moves.

## License

Unomic is source-available under the [Functional Source License, Version 1.1, MIT Future License](https://github.com/Abhilash-3107/fin-copilot/blob/main/LICENSE) (FSL-1.1-MIT).
You can use it, self-host it, read and modify the code, and contribute back.
What you can't do is offer it, or something substantially similar built from it, as a commercial product or service.
Each release becomes available under the MIT license two years after it ships.

Versions 0.1.0 and 0.1.1 were published under the MIT license and remain so.

Copyright 2026 Abhilash Bora.
