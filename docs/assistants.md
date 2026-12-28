# Solon and other assistants

There are two ways to talk to your ledger.
Solon is built into Unomic.
Claude Code, Codex or Cursor can also connect to it from outside.
Both read through the same tools, and changes from either wait for your approval.

## Solon

![Ask Solon, with a message box and four example questions](screenshots/ask-solon.png)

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
Counts, dates, zeros and the share of your income you kept are not.
A provider that tried could still work some amounts out.
It is not sent your statement files or your whole ledger.
With a model on your computer, nothing leaves it.

Every change waits for you.
"Only answers", in Settings > Assistant, keeps Solon from changing anything.
With developer mode on, a button in the message box shows how many tokens an answer used, which tools ran and what was sent to the model.
Every prompt and tool is listed in [docs/ai-reference.md](ai-reference.md).

## Claude Code, Codex or Cursor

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
