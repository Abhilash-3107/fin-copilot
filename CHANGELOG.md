# Changelog

## Unreleased

### Fixed

- A statement could be reported as already added although it had just gone in, when the connection dropped while it was being sent.

## 0.10.0 - 2026-12-30

The first stable release since 0.3.0, with a new name and a new design.
It is also the first with undo, closing a month, Solon and assistant apps.

### Upgrading from 0.3.0

Versions 0.4.0 to 0.9.0 were never published, so 0.10.0 brings everything listed under them in CHANGELOG.md as well:

- a new design that also works on a tablet and a phone (0.4.0 and 0.6.0);
- closing a month once it is checked (0.5.0);
- undo for the changes you make, and restore points in the app (0.7.0);
- assistant apps such as Claude Code, Codex and Cursor, which ask before they change anything, and your year on one page (0.8.0);
- Solon, called Ask AI in the sections below, for questions and changes in your own words (0.9.0 and 0.10.0rc1).

Solon needs a model that passes the check in Settings > Assistant.
Everything else works without it.

### Before you upgrade

Download a backup first: Settings > Data > Download backup.
On the first start the app adds its new tables (migrations 046 to 055) and reads the payee from your UPI lines again.
Your transactions, balances and categories stay as they are.
You cannot go back by installing 0.3.0 on the same folder, so keep that backup.

A few figures are shown differently from 0.3.0.
"Figures that change in this release", under 0.5.0rc1 to 0.8.0rc1 in CHANGELOG.md, lists them.

### A new name

Finance Copilot is now Unomic, from *eunomia*, Greek for good order.
Ask AI is now Ask Solon, after the Athenian statesman who championed it.

- You install and start it as before, with `uvx finance-copilot`.
- Your data stays in the same folder, and nothing in it changes.
- Assistant apps you connected stay connected, under the name they had.
- The browser tab has a new icon.

### Light or dark, as you choose

- Settings > Appearance sets the theme to light, dark or the same as your device, which is how it was before.
  The choice is kept in that browser.

### Statements from more banks

- PDF statements no longer need lines drawn around every transaction.
  Unomic also reads a table from where its words sit on the page, tested on made-up statements in the styles of ICICI, HDFC, SBI, Axis, PNB, IndusInd, Canara and Bank of Baroda.
  As before, a PDF is refused when the running balance does not back up what was read.
- A statement can open with an advertisement or a summary.
  The bank, the account number and the period are read from the page the transactions start on.
- The payee is found in UPI lines as ICICI, SBI, Axis and HDFC write them, so an answer about a payee counts for its later transactions there too.
- Slanted watermarks no longer get mixed into the text.
- An overdrawn balance is kept as below zero.
- A month with one or two transactions can be added when the statement prints its opening balance.
- When a PDF cannot be read, the message says why: it is a scan, it has no table, or the balance does not add up.

### Solon asks what it cannot guess

- Asked to help sort, Solon no longer asks you to confirm a guess that says Unknown, or nothing at all.
  It asks you what those transactions were for, one payee at a time, with a few categories to pick from.
- Asked to help with what is left in a month, Solon now usually starts on it at once, instead of only telling you how many are left.
  When it looks at what is left, or you approve something and the month has more to check, the form to check the rest opens by itself.
- Solon and connected assistants no longer call a month ready to close while guesses in it wait to be checked.
  You can still close it, as before.
- What you pick is saved as your own answer and can be undone.
  Those you skip stay in Check.
- Changes and questions wait in one card on top of the message box, on every screen size.
  It replaces the panel at the side, and folds to one line when you want to read or type.
- A long list of guesses to confirm is grouped by category, and says which category each one gets.

- Tell Solon in your own words that a request is wrong, and the new request replaces the old one.
  The old one no longer waits beside it, and its line in the conversation says Replaced.
- A request about a transaction you have since changed yourself no longer waits for your approval.

### One answer is enough

- Give a payee a category once and Unomic uses it for that payee's transactions that wait in Check and for all later ones.
  It used to take three answers.
- Before you approve a category Solon or a connected assistant suggests, the request says when it will count for future transactions too.
- What is already categorised stays as it is, unless it was copied straight from an answer you have since corrected.
  What an AI model chose with your answers as examples stays too.
- If you give the same payee different categories, you are asked about its new transactions until almost all your answers agree.
- Your answer also beats what Unomic knows by itself, such as Swiggy being food delivery, as long as your answers agree.
- A payee that is only a payment app's or bank's name, like PAYTM, still takes three answers, because many shops share it.
  Until then you are asked about each one.
- A payee you remove in Settings > Rules is asked about, and is no longer categorised from your earlier answers.
- Settings > Rules says which of a payee's transactions a remembered category is for, when it is not for all.
- An older statement added later is categorised from the answers you have already given.
- Undoing an answer takes back what was categorised from it, and settles what waited because it disagreed.
- This works for UPI payees, as before. Card, ATM and bank transfer lines are not remembered.

### Fixed

- Solon says that checking best guesses is optional when a month is ready to close, and what happens to them.
- With amounts hidden, an online model is told when an amount is zero, so Solon no longer writes "₹0" where a count belongs.
- An answer finished in another window could take a few seconds longer to show when you came back.
- "Ask Solon" is no longer on a page while Solon is already open beside it.
- A request from another chat or a connected assistant no longer moves the message box on Solon's full screen where there is room beside it.

## 0.10.0rc1 - 2026-12-27

A release candidate: Ask AI is faster, sends much less to the model, and has new screens.
Run it on a copy of your ledger for a few days before 0.10.0.

### Check your model again

What the model is told has changed, so an earlier pass no longer counts.
Ask AI stays where it was and your conversations can be read.
Press "Check this model" there, or in Settings > Assistant, to ask new questions.
An online provider charges a small amount for the check.

- GPT-6 Luna passes: 24 of 24, twice, on 27 December 2026, with amounts hidden.
- Qwen 3.5 4B through Ollama did not pass on the Mac we tested.
  It had 21 of 24, as before, but once said it had made a change that was still waiting for approval, which counts as a serious mistake.
  Nothing had been changed.
  Built into the app it has not been checked again; it did not pass before.

So with a model on your computer you will probably not have Ask AI after this update.
Everything else works as before.

### New screens

- The message box holds only what you need: add a statement, "Fast", and send.
  A click on "Fast" names the model.
- Answers arrive at a steady pace, with headings, lists, code and tables.
  A wide table scrolls by itself, and an amount is never cut.
- Copy and "Try again" are always there on the latest answer.
  A finished answer is only replaced by another finished one.
- Links that a model writes are not clickable: you see the address as text.
- Beside another screen, drag the edge of Ask AI to make it wider or narrower.
  It keeps the width, and a double click puts it back.
- With developer mode on, a button beside send opens what was sent, how much of it was cached, and each step.

### Several changes at once

- Up to eight changes can wait together, and you decide each on its own.
- "Approve all" can be used once you have opened every one of them.
- The app says so when some of what you asked for was not asked of you yet.

### Less sent, and sooner answered

- A greeting is sent without your accounts, your categories or any tool.
- The descriptions of the tools are 40% shorter.
- One look-up covers up to 24 months.
- A conversation is only added to, so that a provider can reuse what it has already read.
  A long one still loses its oldest part when it no longer fits.
- OpenAI's own service is asked over its Responses API, with light reasoning, and asked not to store the answers.
  What your account with OpenAI keeps is between you and OpenAI.

On our own check, GPT-6 Luna was sent about 30% less and answered about a quarter sooner.

### Use your own API key

- Settings > Categorising has one choice for a key of your own, with Claude, OpenAI or another service, and a list of models for the first two.
- "Test connection" also categorises a made-up transaction, so it says when a model cannot do the work.
- A saved key belongs to the address it was saved for, and is forgotten when the address changes.

### Changed

- Check lists every transaction that "Confirm" would confirm.
  Those that need a look come after them, a few at first.
- Check can be about one month: choose it at the top, or open Check from that month.
- A row in Check says the whole category it would save, and the name on your statement where that is a different one.
- A refund from a shop the app knows is filed as a refund without asking.
- A Zomato payment of 1,000 rupees or more through Razorpay is taken to be a restaurant bill, and asked about, instead of being filed as food delivery.
  This applies to statements added from now on.
  Transactions you already have keep their category.

- "Only answers" is now a setting for the whole app, in Settings > Assistant.
  It holds in every window.
  A conversation that had it on by itself follows the setting now.

- Ask AI asks before every change: "Always allow" and "Allow in this conversation" are gone from it.
  One you already gave it holds until you remove it in Settings > Assistant.
  Connected assistants, such as Claude Code, still have "Always allow".

### Fixed

- Stop could, rarely, leave the model writing for a few seconds.
- A request that lapsed while you looked at it could, rarely, keep its Approve button.
- In Check, a name typed before the categories had loaded could be taken for a new category.
- In Check, a payee's name could be squeezed to a letter a line in a small window.
- An amount could stay in the text for screen readers after you hid amounts.

### For contributors

- The prompts are text files in `finance_copilot/prompts/`.
- `docs/ai-reference.md` shows every prompt and every tool with its inputs, its outputs and what it runs.
  It is generated by `scripts/ai_reference.py`, and a test fails when it is out of date.

## 0.9.0rc1 - 2026-12-25

A release candidate: you can ask about your transactions in your own words, inside the app.
It is called Ask AI.
Run it on a copy of your ledger for a few days before 0.9.0.

### Ask AI

Ask where the money went, what repeats, what someone owes you, or for one payment.
You can also ask it to make a change: a category, a name, a note, a tag, a rule, a subcategory, a group or a pair of transfers.
It has 25 things it can do, 14 that look things up and 11 that change something.
It cannot delete anything, add a statement or change your settings.

- A change waits for you.
  You see it before and after, you can leave transactions out, and you can undo it.
  "Always allow" skips the question for one kind of small change, for the one payee, person, group or rule you approved.
- "Only answers", under the message box, keeps a conversation from changing anything.
- A figure in an answer that the app does not find in your transactions is marked.
  A model can still be wrong about what a figure means, so check what matters.
- Text in your statements and notes is not treated as instructions by the app.
  A model may still follow it, which is why every change waits for you unless you allowed it.
  An "Always allow" you gave covers such a change too.

### Which models can be used

Ask AI appears once the model you chose in Settings > Categorising has passed a check.
You start the check in Settings > Assistant.
It asks 24 questions about made-up transactions, none of yours, and passes at 21 right with no serious mistake.
An online provider charges a small amount for it.

- GPT-6 Luna passes: 24 of 24 on 25 December 2026, with amounts hidden.
- Qwen 3.5 4B on your own computer is on the edge.
  Through Ollama it just passed on the Mac we tested, with 21 of 24.
  Built into the app it did not, with 19 of 24.
  It takes about 15 seconds for an answer, and it more often gets a change or a total wrong.

So with a model on your computer, the check may or may not pass for you, and without a pass you will not see Ask AI.
Everything else works as before.

### What is sent to an online model

The app asks you before the first question.

- It is sent your question as you typed it.
- It is sent what it looks up to answer: your accounts with their bank and the dates your statements cover, your categories, groups and rules, people with their UPI address and relationship, and transactions with their names, dates, notes, tags and bank descriptions.
- Amounts are replaced with placeholders and filled in on your computer.
  Counts, dates and the share of your income you kept are not.
  A provider that tried could still work some amounts out.
  You can turn this off, and then they are sent as they are.
  What you type yourself is not changed.
- It is not sent your statement files or your whole ledger.

With a model on your computer, nothing leaves it.

### Conversations

They are saved in your ledger, so they are in backups and restore points.
You can turn saving off in Settings > Assistant, and delete them all there.
"Delete all data" deletes them too.

### Developer mode

With developer mode on, each answer shows how many tokens it used, which tools ran and what was sent to the model.
That is kept with the conversation, and nothing extra is kept when it is off.

### Also

- The browser tab has a new icon, a letter F in the app's green, for light and dark.
  The colour some browsers give the bar around the page now matches the app's background.

### Before you upgrade

The upgrade adds three tables for conversations and model checks.
It turns nothing on: no model is checked and nothing is sent until you do it.
No figure changes.
As with every upgrade, keep a backup from Settings > Your data.

## 0.8.0rc1 - 2026-12-24

A release candidate: an assistant app can use your ledger, and you approve what it changes.
It also brings what changed since you last looked, and your year on one page.
Run it on a copy of your ledger for a few days before 0.8.0.

### Assistant apps

This is for Claude Code, Codex, Cursor and other apps that speak MCP.
It is off until you turn it on in Settings > Assistant.

What an assistant can do:

- With "Read", it can look things up: transactions, month figures, repeating payments, accounts, categories, groups, people and rules.
- With "Read and change", it can also ask for changes, such as a category, a name, a note, a group or a rule.
  It can ask to add a statement from a file on this computer, delete a statement, save or go back to a restore point, or delete all data.
  It can ask to change your settings, which AI model the app asks, and what assistants may do.
  Each of these waits for you in Finance Copilot, unless you have chosen "Always allow" for it.
- A card says that something is waiting, on any screen.
  It does not take the keyboard from you.
  "Review" shows what would change, before and after.
  You approve or decline it, and for some changes you can leave transactions out.
  A request lapses after a day.
- A change to your transactions, groups, people or rules can be undone, from the message or from Settings > Changes.
  Some cannot be undone there, such as adding a statement, deleting all data and changing settings.

What an assistant cannot do:

- It cannot approve, decline or undo anything.
- It cannot see or set your AI provider's key.
- It cannot turn access on, and it cannot see the token.
- It cannot read or write a backup file.
- Short of deleting all data or going back to a restore point, it cannot change the amounts or categories of a closed month, or which of its payments are paired or grouped, and as what type.
  It can ask you to reopen one.
  Names, notes and tags in it can still change, as can a group member's role, people and labels, and the name of a subcategory, as in the app.
- When it changes the category of several payees at once, the app does not learn those payees from it.

What leaves your computer:

- What an assistant reads here goes to the company that runs its model.
  That includes names, notes, amounts, dates and bank descriptions.
  It is that company's terms that apply to it.
- Finance Copilot itself sends nothing new anywhere.

Always allow:

- For some small changes you can choose "Always allow".
  It covers that kind of change for the one payee, person, group or rule you approved, whatever the new value is.
  The request says which one, for example "Always allow for Uber".
  The same change to anything else still asks, and so does a change across several payees.
  Renaming a payee does not move it to another one.
  Making something new, deleting something, deleting all data and changing settings ask every time.
  The app may then categorise similar transactions of other payees again, as it does after your own changes.
- Settings > Assistant lists what is always allowed, and you can remove each one.
  "Delete all data" removes them all and turns access off.

Who can connect:

- Only programs on this computer, with the token. Web pages are refused.
- The token is shown once. A new one stops the old one at once.
- Approval covers what an assistant does through this connection.
  An assistant that can run commands on your computer could change your files without asking here.

### What changed, and your year

Nothing here changes your data, and no AI is involved.

- This month and the month summary say what changed since the last month you closed, or since the month before: a repeating payment charged a new amount, a new one, one that was not paid, a transaction that may have been paid twice on one day (with the UPI references to take to your bank), and the bank's own fees.
  Nothing shows when there is nothing to say, and closing a month keeps what it said in its summary.
  A month closed before this has no such part.
- While a repeating payment is still listed, a charge of another amount is shown in the month summary and on Money Map instead of "Not paid".
- A year page, from Money Map: April to March or January to December, with what came in, was spent, saved and left, each month, where it went and where you spent most.
  It lists the totals to take to your tax papers (rent, insurance, investments, donations, education, tax paid, salary, interest) with their transactions, to print or save as CSV.
  They are what your statements show: what counts for tax is for you or your accountant to decide.
- Printing with amounts hidden now leaves every hidden figure off the paper: dots stand in its place, or nothing where you were typing or adding a file.
- The sample data shows a price change, a new repeating payment, a possible double payment, a bank fee and a year with tax totals.

### Fixes

- A month chosen while the page was still loading could be replaced by the newest month.
  Your choice now stays.
- With amounts hidden, more ways of writing money are hidden inside sentences: "Rs", "INR", "rupees", "lakh", "crore" and "/-".
- Restoring a backup that names another AI provider address now removes your saved key, and says so before and after.
  The key is not sent to an address it was not saved for.
- Removing the sample data could take away the way to put back a statement of your own that you had deleted before loading it.
  Settings > Changes keeps it now.
- A rule for small payments identical to one you already have is refused.
- Deleting the rule for small payments now says that transactions may be categorised again.
- Other web pages can no longer reach the app.
  Before, a page you had open could erase or replace your data, and one that pointed its own name at your computer could read it.
  If you open the app under a domain name (one with a dot that does not end in `.local`), for example through a reverse proxy or a VPN, set `API_TOKEN` now, or open it at `127.0.0.1` or `localhost`.
  A proxy in front has to pass the `Host` header on unchanged.

### Before you upgrade

This release adds migrations 050 and 051.
It installs one more Python package, `mcp`.
Download a backup first: Settings > Your data > Download backup.

A backup or a restore point never holds who may connect or what is always allowed.
Going back to one keeps what you have now.

### Figures that change in this release

None.
Your transactions, amounts, categories and every month's figures are the same.

## 0.7.0rc1 - 2026-12-24

A release candidate: undo, and a way back.
The changes you make can be undone, from the message that follows them or from a list, and your restore points are now in the app.
Run it on a copy of your ledger for a few days before 0.7.0.

### What you will notice

- Settings > Changes lists what you have changed and deleted, newest first, with what each change did.
  Cmd K finds it too.
  It does not list adding a statement, the categorising the app does on its own, or your settings.
- The message after a change has Undo, and the list keeps it for 12 months.
  A deleted statement can be put back for 30 days.
- An undo keeps what you have edited since, leaves it as it is and names it.
  If it makes the app categorise other transactions again, it says how many.
  In Check too, where undo used to reach back one day and 50 answers.
- An undo that would change a closed month is refused, and names the month to reopen first.
- "Start over" with a statement can be undone, and so can moving a statement to another account.
  A move can be undone only while no statement has been added, moved or deleted since.
- Settings > Your data lists your restore points, the copies saved before actions such as deleting a statement or restoring a backup.
  "Go back to this" replaces all your data with that copy.
  It first tells you what you would lose, and saves your data as it is now.
- "Delete all data" has a box to delete the saved copies too.
  Ticked, there is no way back, and the app tells you if anything could not be removed.

### Fixes

- "Apply to similar" changed the category you see and kept the old one underneath, so renaming or merging the old subcategory later could change those transactions again.
  It no longer does.
  Transactions changed that way before the upgrade are not repaired.
- Moving a statement that held no transactions deleted it.
- Categorising many transactions at once counted every one of the app's guesses as wrong, even a guess you agreed with.

### Before you upgrade

This release adds two tables (migration 048), which hold the list of changes, and drops the table Check used for its own undo (migration 049).
Statements you deleted in the last 30 days appear in the list, so you can put them back.
Other changes made before the upgrade are not in it, and answers given in Check before the upgrade can no longer be undone.
Coming from 0.3.0, the migrations from 0.5.0 and 0.6.0 run on first start too.
Download a backup first: Settings > Your data > Download backup.

The list keeps what each thing was before you changed it, for as long as it keeps the change.
A backup or a restore point holds the list too, so a note or a name you have since replaced is still in the file.
"Delete all data" clears the list.

### Figures that change in this release

None.
Your transactions, amounts, categories and every month's figures are the same.
How sure the app says it is of a later guess can differ a little, now that agreeing with a guess in bulk counts in its favour.

## 0.6.0rc1 - 2026-12-23

A release candidate: a calmer app.
Every screen says less, in plainer words, and Money Map now shows your habits over months.
Nothing is asked of you before you can see your figures: checking what the app guessed is yours to do when you like.
Run it on a copy of your ledger for a few days before 0.6.0.

### What you will notice

- A new look: one new typeface (Instrument Sans, bundled with the app), a quieter palette, and one main button on a screen.
  The menu is This month, Transactions, Statements, Money Map, People and Settings, down the side on a wide window and along the bottom on a narrow one, where More opens the rest.
  Old links and bookmarks still arrive in the right place.
- This month is a short summary: Came in, Spent, Saved and Left, then the one thing worth doing next.
  Its title is the month: click it to choose another from a calendar of the year, or step back and on with the arrows.
- Adding a statement has its own screen, in three steps, and you watch each transaction get its category.
  Chosen files are sent wherever you go in the meantime.
- Check asks about one payee at a time when there is a lot, and one card at a time when there is little.
  You can answer from the keyboard, and choosing a category is the answer.
  One payee is one question however you paid: card, direct debit, standing order, bank transfer or UPI.
  Answers are still remembered for the next statement only for UPI payees, and Check says it will remember only when that is so.
  Undo now takes back only what rested on that answer, in any order.
- A best guess is a category the app chose and you have not checked.
  It counts in your figures and says it is a guess.
  You can confirm many at once, with one Undo.
- A month can be closed once it is over, a statement covers it, its balances check out and every transaction has a category.
  Best guesses no longer stop you.
- Money Map shows spending month by month over 6 or 12 months, and says in plain figures what stands out: a category that keeps rising, a month unlike the others, and what repeats every month.
  Pick a month or a category to see what it is made of.
  A month is only compared with months that have the same accounts, and the page says which month or account is left out and why.
  It does not call a category up or down where transactions with no category could account for the difference.
- What you had on Money Map before is now inside a month: Where it went, Top payees, Day by day (the pace against the month before) and Repeating payments.
  "Kept in each month" is gone; the month columns take its place.
- Transactions is two lines a row, with the month beside the search and everything else behind one Filter button.
  A month's line says how much of "out" was invested or moved between your own accounts, which This month does not count as spent.
- Statements is listed by month, each file with its account, what it covers and its balance check.
  A month is shown as missing only when it sits between months that have statements.
- People shows what is owed each way, with the person you pick beside the list.
- Settings is in four parts, and asks which AI to use and when to ask you in plain words.
- A transaction without a category says "No category", everywhere.
- Searching Transactions finds accented words however they are typed: "École" and "école" now find the same transactions.
- The sample data covers thirteen months, so you can see what Money Map does before you have a year of your own.

### Before you upgrade

This release adds one table (migration 047), which holds a deleted statement for thirty days. It changes no existing table.
Coming from 0.3.0, the migration from 0.5.0 (the month close) runs on first start too.
Download a backup first: Settings > Data > Download backup.

### Figures that change in this release

Your transactions, amounts, categories, people, groups, rules and every month's money in, spent, invested and left are the same.

- A repeating payment shows the amount of its last charge to the paisa or cent, the same on every screen.
- Repeating payments are now found however you pay, not only by UPI: a loan taken by direct debit, rent by standing order or a subscription on a card are listed.
  What repeats every month, and what is committed each month, can be higher than before for that reason.
  Charges of one payee within 1% of each other count as one payment, so a price that moves by a few cents stays in the list and two plans at different prices stay apart.
- Top payees include those paid by card, direct debit and the like, under the name the bank line prints.
  Cash withdrawals, cheques and lines that name nobody are left out.
  Months closed before the upgrade keep the summary written when they were closed.
- A month counts as complete on Money Map only when every account in view covers it.
- Coming from 0.3.0, read the 0.4.0 and 0.5.0 sections below as well: a person's "net" is replaced by their balance, and a month's top payees are ten where there were eight.

## 0.5.0rc1 - 2026-12-14

A release candidate: the month close.
A month is now something you finish.
You add its statements, sort what is left, and close it.
A closed month keeps a summary, and nobody changes its payments by accident.
Run it on a copy of your ledger for a few days before 0.5.0.

### What you will notice

- This month replaces the Dashboard, and it is short enough to read on one screen.
  It shows Kept, Came in, Went out and Invested, the checklist for closing the month, the five biggest categories, and what is spoken for each month and whether it was paid.
- Money Map stays, under This month in the menu.
  It holds the detail: every category, the top payees of the month (ten, each a way into the Ledger), the spending pace against the month before, and Kept in each month.
  Kept in each month now draws a month that lost money to the left of a zero line in red; before, it drew it like a gain.
- To sort is calmer.
  One progress bar sits on the card, the queue ends where the card ends, a long payee name wraps to two lines, Undo sits quietly beside Skip, and a guess that is weak says "A weak guess" instead of "Best match for this kind of payment".
- Each month has a checklist, one line per account: the statements cover the month, every balance checks, every payment has a category, nothing is waiting in To sort.
  When every line is done you can close the month, and until then the button says what is missing.
- Closing keeps a summary of the month, which you can print (Hide amounts applies to it), and tells you which payees you sorted that now sort themselves.
  A closed month is locked: its payments, categories, pairings and groups cannot be changed, and every screen says so in plain words.
  Names and notes can still be edited.
  Reopen the month to change it.
  A statement that would add payments to a closed month is refused, naming the month.
- People holds Groups, and every person has one balance: what they owe you less what you owe them, made of the groups they are in, which add up to it.
  Sent and received are shown as they are, and "net" is gone.
- The menu says what things are: This month, To sort, Ledger, People, Statements, Settings.
  Old links and bookmarks still arrive in the right place, and Settings is split into views with their own addresses (Teach Me is now Sorting).
- Closed months show a mark in Your books on Statements.
- A payment can now be in only one group: adding it to a second is refused.
  Payments that are already in two groups are left as they are.

### Before you upgrade

This release adds a migration (two tables for closed months, and the rules that lock them).
It changes none of your existing data, but download a backup first: Settings > Data > Download backup.

### Figures that change in this release

None of your figures move.
Every payment, balance, category, person, group, rule and every month's In, Out, Invested and Kept is the same as in 0.3.0.
One thing you may look for is gone: a person's "net" (replaced by their balance).
Money Map's top payees list ten payees where 0.3.0 listed eight; the first eight are the same.
The upgrade test opens a ledger made by 0.3.0 in this release and lists each difference.

## 0.4.0 - 2026-11-30

A new look, and the app now works on a tablet and a phone.
Every screen is rebuilt on one set of colours, type and controls.
It is dark by default, and light when your system is set to light.
Nothing about your ledger changes: no figure moves, and your data is not touched.

### What you will notice

- Everything has the same look: one typeface (Geist, bundled with the app, nothing is loaded from the internet), one set of buttons, fields, tables and dialogs, and one page width, so the top bar lines up with the title and the blocks under it on every screen.
- A tablet or a phone gets its own layout.
  The menu opens from a button below 1024 pixels wide, each payment in Transactions becomes a short card with its amount in view, the filters move into a sheet (the search, account and period stay on the bar from 1024), and no screen scrolls sideways.
- You can use the app from the keyboard alone, from adding a statement to sorting a payment in Teach Me.
  Every control shows where the focus is, every table, dialog and form names itself for a screen reader, the page has a skip link, text meets the contrast standard in both themes, and animations stop if your system asks for less motion.
- Charts follow the theme and say what they show to a screen reader, with their numbers in a table.
- Statement menus, notifications and dialogs behave:
  - the menu on a statement row no longer closes by itself while you reach for it;
  - a notification that appears over a dialog, such as Undo, can be clicked;
  - Escape closes a tooltip before it closes the dialog under it;
  - the search opens inside an open payment, takes what you type, and Escape closes it before the payment;
  - keyboard focus is no longer lost when you close a payment, or switch a rule or a policy in Settings;
  - the filters in Transactions stay on one row, refresh button included, from 1280 pixels wide (between 1024 and 1279 the amount range, sources and categories are in the Filters sheet);
  - a disabled button is visible on every background, and a checkbox looks like a checkbox and not a circle.
- Amounts you type into the filters are blurred with the rest when amounts are hidden.
- Teach Me is easier to work through:
  - "Another category" is now a dropdown.
    Click it, or press / or the down arrow, and you see every category with its subcategories, and you can still type to narrow the list or to add a new one;
  - Previous and Next (the P and N keys) move through the payments without answering, and a payment you already answered shows your answer, with a Change answer button that takes it back through Undo, so the counts and your ledger stay right;
  - the queue is listed beside the card from 1024 pixels wide, and in a sheet below that, one line per payment with its payee, date and amount, marked sorted, set aside or waiting, and a click jumps to it;
  - each suggestion explains itself in plain words, such as "4 similar payments you sorted went under Food & Dining", and "AI guess, 62% sure" now reads "Best match for this kind of payment".
- How the app works inside stays out of sight unless Developer mode is on (Settings).
  Transactions has no source column, source filter or percentage, the payment panel has no source label or confidence bar, the "by rules, from history, by AI" counts after sorting are gone, and the CSV and JSON download no longer carry the source and confidence columns.
  A link that asks for a source shows every payment.
  Whether a payment is still to be sorted is still shown.

### Before you upgrade

This release has no migration.
Your database is opened as it is, so there is nothing to back up for this step (a backup before any upgrade is still a good habit: Settings > Data > Download backup).

### Figures that change in this release

None.
Every payment, balance, category, person, group, rule and every figure on the Dashboard and Money Map is the same as in 0.3.0.
The upgrade test opens a ledger made by 0.3.0 in this release and finds no difference.

## 0.3.0 - 2026-11-29

Several statements make one month.
Your accounts have names you can give, a statement can move between them, and a file that overlaps one you already added brings only the payments that are new.
A transfer between two of your own accounts is paired and counted as neither spending nor income.
The Dashboard, Money Map and Transactions show one month across all your accounts, with an account filter, and Add Statement shows which accounts and months your statements cover, with the gaps.
CSV, XLSX and XLS statements are read as well as PDFs, and you can write a note on any payment.

### Upgrading from 0.1.2

0.3.0 is the first stable release since 0.1.2.
0.2.0 was published only as a release candidate, so 0.3.0 also brings everything listed under 0.2.0 in CHANGELOG.md.
On its first start on a 0.1.2 ledger it makes the 0.2.0 changes first, then the ones below.

### Before you upgrade

Download a backup first (Settings > Data > Download backup).
This release rewrites data in your ledger, and the new version cannot be undone by installing the old one on the same folder.
On the first start of 0.3.0 it applies migrations 041 to 045:

- gives every statement an account, found by its bank and the account number it prints, and makes a table of your accounts.
  Text you typed with the old Rename becomes the account's name;
- records, for each statement, how many payments its file held, how many of them were new and whether its balances check out;
- rebuilds the table that holds your labels so a label can come from a paired transfer.
  Every label keeps its category, merchant name, tags, source, confidence and time;
- adds the places that hold your notes on payments, the transfers you take apart, and the spreadsheet layouts the app remembers.
  They start empty and rewrite nothing you have.

Nothing is paired and no payment is dropped on upgrade.
Pairing happens when you add a statement, and overlaps are only looked for in files you add after upgrading.

### Figures that change in this release

Your payments, amounts, dates, balances, people, groups and rules are unchanged.
Categories are unchanged too.
What moves is what counts as spending and how months are compared, so the same ledger reads differently on these screens:

- Transfers between your own accounts leave In and Out.
  A paired transfer is sorted as Self Transfers on both sides, so neither the money out of one account nor the money into the other counts.
  A ledger with one account has no pairs, so nothing changes there.
- A payment that waits on a possible transfer counts as not sorted.
  When a debit and a credit of the same amount in two of your accounts look like one move, both are offered in Teach Me until you answer.
  The money in shows on the In tile as "not sorted yet", and the Dashboard's unsorted count lists the payments out.
- Money that came in and is not sorted yet is no longer called a refund or payback.
  The In tile used to say "incl ₹X in refunds and paybacks" for every credit that was not earned income, sorted or not.
  It now says that only for credits you or the app sorted as refunds and paybacks, and shows the rest as "incl ₹X not sorted yet".
  On a ledger with unsorted credits, the refunds and paybacks figure falls by that amount.
- A refund counts in the account of the purchase it pays back, and Uncategorized never nets a refund.
  A refund in another account no longer turns a category negative there.
- A comparison with the previous month is shown only when every account in the view can be compared fairly.
  Otherwise there is no delta and one line says which account and why (an account that started this month, or a month its statements do not cover from the start).
  A month still running is compared account by account over the same days.
- Money Map's refund netting was stale in every earlier release: it could stay wrong after a change until the app was restarted.
  It now follows your changes at once.
- The Sorted column counts a payment waiting on a pair as not sorted.

### Accounts

- Every statement belongs to an account, found by the bank and the account number it prints.
  Until you name an account it is called by its bank and the last four digits (Kotak ··4321).
  The full number is never shown.
- Name an account from its row on Add Statement, or on the line that says where a file landed.
- Move a statement to another account, or to a new one, from its menu.
  A move keeps your labels, notes, names, groups and links on the payments, and the message says what it left out and what stayed behind.
- A file that prints no account number joins the bank's only account, and a statement from another bank starts its own.

### Overlapping statements

- A file that covers days you already have adds only the payments that are new.
  The file's row says what it covered, how many payments were new and how many were already in your ledger, and the balance check is the whole file's, so an overlap never makes a statement look unbalanced.
- A file with nothing new is refused with a plain message.
- A file whose dates overlap but whose payments match none of yours is held for you to confirm, with the accounts it could belong to.
- Deleting or moving a statement says what happens to payments another statement also had.

### Transfers between your own accounts

- When a statement lands, a transfer that leaves one of your accounts and arrives in another is paired when it is clear (the lines name your own account, the amounts and days agree).
  Each side says where the money went or came from ("Moved to Axis ··1234") and is counted in no In or Out figure.
- Unpair takes both payments back to Teach Me, and Undo puts the pair back.
- A same-amount pair that nothing says is your own money is offered in Teach Me, with the reason, and a number key pairs it.

### One month across accounts

- Dashboard, Money Map and Transactions show one month across all your accounts; Teach Me and search show which account a payment is in.
  With two or more accounts an Account filter picks one; the choice is remembered and drill-through links name it.
- The running balance column shows when one account is selected.
- The month picker lists the months that have payments.
  A statement can start in one month and run into the next, so months come from the payments.

### Add Statement shows your books

- A grid of accounts by months shows what each cell holds, how much of the month it covers, whether the balances check out and where a statement is missing.
  A cell opens Transactions for that account and month.
- The moves between your accounts are listed, with a note that they are not counted.

### Spreadsheets

- CSV, XLSX and XLS statements go through the same path as PDFs: balance check, overlaps, pairing and sorting.
- When a file's columns are not recognised, a form asks once what each column is and which account the file belongs to, and remembers the answer for the next file with the same header.
  Dates that could be read two ways are asked about once per layout.
- Files that are unreasonably large or malformed are refused quickly.

### Notes

- Write a note on any payment.
  It is shown wherever the UPI note was and is found by search, and it never changes how a payment is sorted.

### Known limit

Payee names, remembered payees and recurring detection work fully only for the Kotak description layout until 0.4.0.
A second account at another bank is balanced, deduplicated and paired, and its rows show the bank's own line.

### For contributors

- J10 drops three statements together (two banks and an overlapping export) and checks the accounts, the overlap, the pair, the books and the account filter.
- The upgrade journey no longer depends on the day it runs.
  The previous release's demo is seeded on the pinned day with that release's own seeder, the new release opens it on any day (`FC_UPGRADE_TODAY`), and no entry in `e2e/upgrade/expected-changes.json` is optional.
- `finance_copilot/tests/fixtures/sample_statement_transfer_out_late.pdf` is a second export of one fixture account, made by `scripts/make_smoke_statement.py`.

## 0.2.0 - not released as stable

Published only as 0.2.0rc1 (2026-11-18).
Its changes reach a stable release in 0.3.0.

The app speaks in your words, and the core job, sorting what the machine could not, can be done from the keyboard.
Every payment is shown by who it went to and what you wrote, you can rename it, sorting starts by itself when a statement lands, and a failure says it failed and offers Retry.
Every number on screen agrees with every other number or says what it counts, and Teach Me holds every payment that still has no category.
The categorizer and the statement reader got a round of fixes, and there is now a browser test suite behind all of it.

### Before you upgrade

Download a backup first (Settings > Data > Download backup).
This release rewrites data in your ledger, and the new version cannot be undone by installing the old one on the same folder.
On the first start of 0.2.0 it:

- fills category ids that sample data left empty, and moves "skipped" from the label to the payment;
- re-reads every payment's description and stores what it finds;
- removes a trailing "Closing Balance" or "Opening Balance" from a payment's description, which an older Kotak reader had left there;
- clears a merchant name that has two or more slashes in it ("UPI/NAME/1207.../self"), where a machine copied it from the bank line.
  A merchant you typed or imported yourself, or set with your own rule, is kept, whatever it contains;
- deletes a subcategory that has exactly the same name and parent as another and that nothing uses (no label, rule or policy).
  The copy that is used stays;
- adds the places that hold the names you give to payees and payments, the records that let Teach Me undo an answer, and what a waiting sorting job covers.
  They start empty and rewrite nothing you have.

A migration that fails now rolls back whole instead of stopping halfway.

Only one copy of the app can use a data folder at a time.
Starting a second copy on the same folder no longer touches it: it opens the copy that is already running, or tells you to quit that one first.

To go back to 0.1.2, do not run it on the same folder: on a ledger 0.2.0 has opened, 0.1.2 fails (Teach Me does not load), and a 0.1.2 backup restored into 0.2.0 is migrated again.
Run `uvx finance-copilot==0.1.2 --data-dir <a new folder>` and restore your backup there (Settings > Data).

### Figures that change in this release

Your payments, amounts, dates, balances, people, groups and rules are unchanged, and so are In, Out, Invested and the Kept tile.
Categories are unchanged too, apart from an unused duplicate subcategory (above).
What moves is how some of them are added up, compared and named, so the same ledger reads differently on these screens:

- The Dashboard headline.
  It used to say you "kept" what you invested plus what stayed in the bank.
  Kept is now In - Out - Invested everywhere, in the headline, the tile and Money Map, and the headline says what you invested.
  Expect the headline to drop by the amount you invested that month.
- Comparisons for a month still running.
  A partial month is compared with the same days of the previous month, not with all of it, and the screen says the month is in progress.
  The first month in your ledger has no month before it, so it shows no comparison and no change, instead of comparing with zero.
  "What changed" for a month still running also leaves out a category the same days of the previous month did not hold, and lists one that held money then and none now.
  "What changed" never names Uncategorized, which the unsorted figure and its own row already cover, so the next biggest move is named in its place.
- Where it went.
  The rows now end with the lines that make them add up to Out (Transfers and cash, and refunds and paybacks taken off the rows above), plus a total.
  The category rows themselves are unchanged.
- The unsorted figure.
  One definition everywhere: a payment with no category counts, whether it has no label at all or is labelled Uncategorized.
  The Dashboard, Money Map and the Uncategorized filter on Transactions show the same number, and what you click through to adds up to it.
- Recurring.
  "Spoken for each month" on the Dashboard used to add every active recurring charge, and Money Map added only the monthly ones, so they disagreed.
  Both now show the monthly charges that are still running, and the header equals its rows.
- The people panel on Money Map.
  It shows the month it sits on.
  It used to show all-time totals under every month.
- The Sorted column on Add Statement.
  It counts the payments Teach Me is not waiting on, the same as everywhere else.
  It used to count every payment the machine had labelled, however unsure it was, so it reads lower for a statement with guesses still to check, and for payments labelled Uncategorized.
- Names, not money.
  A recurring charge, or a row under Top payees on Money Map, for a payee with no merchant name is now listed under the payee exactly as the bank printed it (CHAI WALA CORNER where it used to read Chai Wala Corner), the same name Transactions, Teach Me and Money Map use.
  No amount, count or category moves.

### Your payments, by name

- Rows on Transactions lead with who the payment went to, and under it what you wrote and how it was paid.
  The bank's own line moved behind the row, under "As printed on the statement".
- Rename a payee, and every payment to it, past and future, carries the name, or rename just one payment.
  A name only changes what the payment is called: categories, rules, search by the bank's text and matching are untouched.
  Search and the Money Map drill-through find the names you chose.
- Money out reads in ink with a minus and money in in green with a plus.
  Red is kept for a change in the bad direction.
- The same payee is called the same thing on every screen.

### Adding statements

- Sorting starts by itself when a statement lands, and waits its turn behind any sort already running.
- Drop several statements at once.
  Each file shows its own progress, balance check and summary, files that are not PDFs are refused up front, and the summary leads to Teach Me.
- Add Statement says which banks it reads, how a locked PDF is handled and that nothing leaves your computer, before you add the first file.
- Each statement has a menu (Rename, Start over, Delete), and the machine controls that used to sit on the page are gone.
- A sort the app was closed in the middle of goes back in line at the next start.
  If it is interrupted a second time it fails with a plain message instead of coming back for ever.
  Deleting a statement waits for a sort that is running instead of failing.

### Teach Me

- Every payment without a category now reaches Teach Me, including payments with no label at all and ones the machine labelled Uncategorized.
  A card with no guess offers no Confirm, and it says "Nothing to sort yet" on an empty ledger instead of "All done".
- The sort card shows at most three suggestions with the reason for each, and number keys pick one.
  Type to find any category, and the payee and the note are decoded for you.
  There is no Confirm on Uncategorized, and Uncategorized is no longer offered as an answer.
- The keys: 1 to 3 choose a suggestion, Enter confirms, / finds another category, S skips, Z undoes your last answer, A does the same for all payments from this payee, and ? lists every shortcut.
  B and C are gone, and Z replaces Back.
- One message at a time, with Undo.
  Undo puts back what your last answer changed, one answer or "do the same for all", and it is kept for a day, up to your last 50 answers.
- Shortcut keys never fire while you type, and an open dialog or sheet blocks them.
- Skipping a payment sticks for every kind of payment, and the "set aside" count and the done check come from the server.
  The phantom skipped item is gone.
- A failed load shows the error with a Retry button, never the done screen.
- Keyboard focus moves to the new card, and Enter on a button or chip no longer also triggers the card's shortcut.
- The queue asks one question per payee and direction, with "Do the same for all N payments to <payee>" (on for businesses, off for people), and you can make your own category or subcategory from the card.
- Review policies (Settings > Rules) sort small payments to people in one rule of thumb, and a human label re-decides the machine labels it could change, so you teach each payee once.

### Errors, search and shortcuts

- A block that cannot load says so, in place, with a Retry button.
  It never shows an empty state or a stale count in its place.
- A search field in the header opens the command palette, and `?` opens a sheet of every shortcut.
  Choosing a payment in the palette opens that payment.
- Dialogs and pickers obey Escape and Enter.
  A dialog that deletes something opens on Cancel, and Enter never confirms it.

### Groups and people

- Rename a group, give it a note and labels.
  The group header stays current after an edit.
- A group or a person with a name that already exists is refused, even when two are created at once.
- A change to a person leaves the fields you did not touch as they were.

### The words

- One vocabulary: sort, payee and payment replace annotate, merchant and transaction outside developer mode.
  The payees the app has learned to sort on its own are "Remembered payees" (Settings > Rules), and what finds similar payments to compare against is "Matching similar payments" (Settings > AI & Model > Advanced), where the old AI memory was.
  A failure says what could not be done ("Couldn't load the payments.") and then why, and the app's own messages say payments and sorted too.
- The machine settings moved into Settings under Advanced.
  AI & Model leads with a plain sentence about what is switched on, and the Insights tab is now called Teach Me (old links still open it).
- The two dim greys and the accent blue are no longer used for small text, and white on the accent colour is deeper, so everything small reads at a contrast of at least 4.5 to 1.

### Sample data

- A quiet strip tells you while sample data is in the ledger, and you can remove it in one click from the strip, Settings > Data or Add Statement.
  Removing it leaves anything you added.
  On the hosted demo it is not offered.
- Uploads are refused while sample data is present, so the two never mix.
  If a ledger made by 0.1.2 holds both, the strip offers to remove just the sample rows.
- Sample data now carries category ids, so Settings > Categories no longer reports every sample subcategory as an orphan.
  A ledger seeded by 0.1.2 is fixed on first start.
  Sample payments from 0.1.2 also lose their hand-written notes, because the notes are now read from the payment's description, as for real statements.

### Groups, People and Money Map

- The group header shows your share and who owes you, or "Settled", instead of calling the gross outflow "net".
  Who owes whom is never netted across people.
- Every per-person figure says what it counts and over what period: People reads "more sent" or "more received" over all time, with no red for sending money, and Money Map says its figure is for the month.
- The Transactions Uncategorized filter includes payments with no label, and shows a count with what went out and came in.
  The summary line describes exactly the rows listed.
- Month screens no longer offer All time, and the month picker only offers months the data covers.
- Landlord is offered as a relationship.
- The Settings links on Add Statement open Settings instead of the Dashboard.

### Privacy mode

- Percentages, the Kept rate, the chart, chart tooltips, the palette hint, toasts and server messages no longer show amounts while privacy mode is on.

### Statements and categorization

- Kotak's new statement layout (mid-2026) is read, and the bank is identified from the statement header, not from a counterparty named in a line.
  A locked PDF says it needs a password.
- Payment descriptions are read once, by one grammar, so lowercase bank codes and payee names containing a slash (M/S.) no longer trigger the format warning.
  The first start of 0.2.0 re-reads your stored descriptions and rebuilds what Matching similar payments compares against (Settings > AI & Model > Advanced) in the background.
  For some UPI layouts the payee now includes the word after the name (SWIGGY/ORDER where 0.1.2 showed SWIGGY), so a payee, and a remembered payee listed in Settings > Rules > Remembered payees, can appear under the longer name.
- Merchant knowledge: well-known merchants the rules missed are recognised, and personal names are not labelled Self Transfers unless you have told the app the account is yours.
- Matches from your own history count only when the neighbour is similar enough to be evidence, so teaching more merchants no longer makes exact matches score lower.
- Subcategory names the machine writes outside your taxonomy are snapped to the one they plainly mean, and Settings > Categories has a Tidy up panel for look-alike and orphaned subcategories.
- Sorting no longer fails with "database is locked" while a run is going, a stopped AI provider ends a run in seconds with a clear message, a hung one after two timed-out payments, and one bad answer fails one payment, not the run.
  `LLM_TIMEOUT_S` sets the per-call timeout.
- OpenAI reasoning models (for example gpt-6-luna) work through the OpenAI-compatible provider.
  They refuse `max_tokens` and a temperature of 0; the app now sends the request again in the form the model accepts, remembers that for the model, and keeps every resend inside the same time limit.
  `LLM_REASONING_EFFORT` (for example `none` or `low`) is sent as `reasoning_effort` when set; a model that does not take it gets the request without it.
- Plurals read correctly, and no visible text contains an em dash.
- Transactions keeps All time, or the month you chose, when the statement list finishes loading after the page; it no longer flashes the newest statement or fetches its payments first.
- Dashboard, Money Map and Transactions wait for the month to settle and ask the server once, so a slow statement list can no longer swap their figures or an error you are reading.

### Removed

- The terminal `review` command is gone.
  Use Teach Me in the app.
- Forget, the per-statement control that cleared one statement's AI memory, is gone.
  The next launch rebuilt the memory anyway, so it did nothing lasting.
- The per-statement Build control on Add Statement moved to Settings > AI & Model > Advanced > Update now, which shows how many sorted payments are ready to match and adds the rest.

### For contributors

- `FC_TODAY=YYYY-MM-DD` pins the date the app believes it is, for tests and demos.
- `scripts/eval.py` records the provider and model that answered, and skips golden rows whose payment has left the ledger (with a count) instead of stopping.
- CI runs the test suite against the installed wheel on every pull request, as the Release workflow does.
- `e2e/` holds Playwright journeys that drive the built wheel, and CI runs them on every push.
  The Release workflow also runs the upgrade journey, which opens a ledger made by the previous release in the new one and fails on any change not listed in `e2e/upgrade/expected-changes.json`.

## 0.1.2 - 2026-11-08

Packaging fixes, and a license change.

### License

- Finance Copilot is now source-available under FSL-1.1-MIT, shipped as the `LICENSE` file inside the package.
  You can use it, self-host it, modify it and contribute; offering it as a competing commercial product is not allowed.
  Each release becomes MIT-licensed two years after it ships.
  0.1.0 and 0.1.1 were published under MIT and stay that way.

### Fixes

- The installed app no longer reads a `.env` from the folder you launch it in.
  Running `uvx finance-copilot` inside a project whose `.env` set `DB_PATH` or an AI endpoint used to open that database or endpoint silently.
  Real environment variables and `--data-dir` still apply; a source checkout still reads its own `.env`.
- The terminal running `finance-copilot` no longer fills with a line for every request to Ollama.
- The "running at" message shows up even when the output goes to a file or another program.
- PyPI lists the supported Python versions, and the source archive no longer carries an unrelated deploy README.
- Stable dependencies are capped below their next major version, so a breaking upstream release can't break fresh installs.
- `python -m finance_copilot.cli version` reads the installed version instead of a hardcoded one.

## 0.1.1 - 2026-11-08

Documentation fixes for the PyPI page.

- The README no longer shows broken screenshots on PyPI, and its description of the pipeline, AI options and LAN access matches the app.
- PyPI now links to the changelog and the issue tracker.
- `finance-copilot version` now prints 0.1.1; it was still saying 0.1.0.

## 0.1.0 - 2026-11-08

The first public release: a one-command local app (`uvx finance-copilot`).

### Install and run

- One command: `uvx finance-copilot` installs, starts on localhost, and opens the browser.
- Your data lives in one SQLite file in the platform app-data folder; `--data-dir` moves it, and now always wins over a `DB_PATH` in a local `.env`.
- Works with no AI at all: rules, your history, and your own rules categorize without a model.
- AI when you want it: Ollama, any OpenAI-compatible endpoint, or a fully local model (`finance-copilot[local-llm]`, Qwen 3.5 4B downloaded in-app with resume and checksum verification).
- Runs on Python 3.10 to 3.15.
  On 3.15 the built-in embeddings are off (onnxruntime has no 3.15 wheels yet); `uvx --python 3.14 finance-copilot` gets them.

### Categorization

- Write your own rules in Settings > Rules: a word or phrase, the category it means, a live preview of what it matches, and an optional one-click apply to existing transactions that never overrides labels you set yourself.
  Your rules run before the built-in rules and anything learned.
- Learned merchant rules, history-based matching, and the AI stage, with a review queue for low-confidence guesses.

### Your data

- Backup downloads leave out your AI provider's API key, so they are safe to share.
- Restore a backup from Settings > Data; your current data is kept as a `pre-restore-<timestamp>.db` file first.
- Delete-everything says exactly what it removes, settings included.

### Fixes since the 2026-07-27 review

- Group settle-up counted repayments at half their value; money a friend sends back now counts in full, and the transaction type decides how payments you made are shared.
  Groups can tag people by name, and fully settled groups say so.
- Bulk recategorizing no longer fails on transactions deleted since the page loaded, and returns immediately instead of re-embedding row by row.
- Re-embedding an already-embedded transaction always failed silently (sqlite-vec rejects `INSERT OR REPLACE`); relabels and provider switches now refresh the vector memory.
- The optional LAN token check is constant-time and also protects the API docs pages.
- Searching a whole-rupee amount finds amounts with paise.
- Test connection no longer reports success for model settings that failed to save.
- Quitting after using the local model no longer crashes on macOS.
