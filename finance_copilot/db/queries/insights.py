"""Server-side aggregation for the Insights page.

Every number on the Insights page is computed here so the client receives one
small summary payload instead of the whole transaction table. Definitions:

- The verdict tiles are a cash view: In is every credit that arrived (except
  Self Transfers and Opening Balance artifacts), Out is every debit that left
  (except Self Transfers and Investments), Invested is Investment debits, and
  Kept is In - Out - Invested. The identity In = Out + Invested + Kept holds
  by construction, so the tiles can never contradict each other no matter how
  well credits are linked or annotated. Earned (true income: Income credits
  excluding the Refund and Opening Balance subcategories) rides along so the
  UI can disclose how much of In was income vs money coming back.
- The category breakdown uses net spend instead: spend excludes Self
  Transfers, Investments, Transfers (money to people, covered by the people
  ledger) and Income. Unannotated debits count as spend (Uncategorized).
  Because Out is gross and the rows are net, the payload also carries the
  reconciling rows (Transfers and cash, Refunds and paybacks taken off the rows above, other debits), so
  rows + extras always sum to Out exactly (breakdown.total == verdict.money_out).
- "Not sorted" has one definition (common.unsorted_sql): a payment with no
  annotation, whose category is NULL or Uncategorized, or that could be one side
  of a transfer between the user's own accounts which pairing was not sure
  enough to make. Every figure here that groups by category reads the effective
  category (common.effective_category_sql: Uncategorized when not sorted, else
  the label), so the unexplained figure, the Uncategorized breakdown row and the
  Transactions filter are the same rows, and In, Out, Invested and Kept still
  add up with them.
- Net spend is gross debits minus offsets. Offsets come from, in order:
  credits linked to a debit via transaction_links, credit members of expense
  groups typed split/reimbursement/refund (allocated across the group's spend
  debits pro rata), unlinked credits annotated with a spend category (the
  label itself asserts "money coming back for this kind of spending"), and
  unlinked Income > Refund credits (attributed to the category of the debit with the
  same counterparty it is for, see below, else to the most recent spend
  debit of the exact same amount; a credit attributable to no category nets
  nothing). Offsets land on the day the credit arrives (cash view), so they
  sum over any date range.
- Offsets attributed to a specific debit are capped at that debit's amount,
  so a charge is never netted below zero across mechanisms (e.g. a grouped
  concert charge whose friends' shares came in and which was then fully
  refunded after cancellation). A refund matched by payee is for one debit of
  that payee: the newest one with capacity left, but the one of exactly the
  refund's amount first. If that debit is not sorted (or has no label at all)
  the refund nets nothing until it is.
- A best guess (annotations.guess_condition, the Check queue's own condition) counts
  under its guessed category like any label, and is marked: `guesses` says how many of
  the month wait to be checked and the money out they make up, and each breakdown row
  says which part of it that is (`guess`, see mark_guesses).
- Everything is computed over date windows, not a month string, so a month
  still in progress is compared like for like: each account is compared over the same
  days of the previous month as it is covered to this month. A comparison is shown only
  when every account counted in the view can be compared (its statements cover those days
  of the previous month); when one cannot (a new account, a month it has no statement for,
  a hole at the start of this month) the view shows no delta at all and says which account
  and why (see _period_windows).

Additivity across accounts (summarize_insights with account_id): the figures of the
accounts add up to the figures for all accounts for
- the verdict tiles (In, Out, Invested, Kept, Earned), and the previous month's figures
  over the accounts and days compared (`verdict.prev`), whenever a comparison is shown;
- each category's gross, net, offsets (an offset counts in the account of the debit it
  pays back), previous net and delta, for every category that has spending this month
  in the accounts that list it; the unsorted figure and the sorting coverage; and the
  people ledger, each person's sent, received, net and count, and the unmatched payments.
They do not add up for
- recurring charges: a charge is recurring when it repeats across months at one
  merchant, which is judged over the payments in view, so two accounts' halves of a
  pattern may each fall short and the whole may qualify (or the reverse);
- top merchants: ranked and cut to ten in each view;
- what changed: the top three shifts of each view;
- the balance line: always one account's, never a sum;
- the period itself: a month is complete only when every counted account is.
"""
from __future__ import annotations

import calendar
import sqlite3
import zlib
from collections import Counter, defaultdict
from datetime import date, timedelta
from statistics import median

from finance_copilot.db.queries.accounts import account_labels
from finance_copilot.db.queries.annotations import guess_condition
from finance_copilot.db.queries.app_settings import get_confidence_threshold
from finance_copilot.db.queries.common import (
    ALL_ACCOUNTS,
    UNCATEGORIZED,
    account_scope_sql,
    effective_category_sql,
    effective_subcategory_sql,
    unsorted_sql,
    waiting_on_pair_sql,
    windows_condition_sql,
)
from finance_copilot.db.queries.coverage import covered_ranges, month_coverage, statement_spans
from finance_copilot.db.queries.payee import PayeeGroups, payee_groups
from finance_copilot.db.queries.transactions import payment_months

NON_SPEND_CATEGORIES = ("Self Transfers", "Investments", "Transfers", "Income")

# Debits that never count as Out (the tiles are a cash view of money that left
# for good: moving money between own accounts or into investments is not spend).
OUT_EXCLUDED_CATEGORIES = ("Self Transfers", "Investments")

# The rows listed after the category rows, and the categories whose payments each one is.
# The refunds line is what came off the rows above: it is no category's payments.
EXTRA_ROWS = {
    "transfers": ("Transfers",),
    "other": tuple(sorted(set(NON_SPEND_CATEGORIES) - set(OUT_EXCLUDED_CATEGORIES) - {"Transfers"})),
    "paid_back": (),
}

# Credit-side link/group types that offset spending rather than being income.
OFFSET_TYPES = ("split", "reimbursement", "refund")

# A recurring charge whose last occurrence is older than this (relative to the
# newest transaction in the ledger) is reported as stopped, not active.
STOPPED_AFTER_DAYS = 45

# An amount paid to one payee more often than this, per month it is paid in, is a habit at a
# fixed price (a canteen, a metro fare): no commitment, and nothing odd when it repeats.
HABIT_PER_MONTH = 1.5

# Commitments by definition: two months of one are enough, three of any other.
COMMITMENT_CATEGORIES = ("Subscriptions", "Investments")


def _prev_month(month: str) -> str:
    year, mon = int(month[:4]), int(month[5:7])
    if mon == 1:
        return f"{year - 1}-12"
    return f"{year}-{mon - 1:02d}"


def _month_bounds(month: str) -> tuple[date, date]:
    year, mon = int(month[:4]), int(month[5:7])
    return date(year, mon, 1), date(year, mon, calendar.monthrange(year, mon)[1])


def _days_words(first: str, last: str) -> str:
    """Days of one month in words: "1-20 Oct", "5 Oct", or "October" for the whole month."""
    a, b = date.fromisoformat(first), date.fromisoformat(last)
    if a.day == 1 and b.day == calendar.monthrange(b.year, b.month)[1]:
        return calendar.month_name[b.month]
    if a == b:
        return f"{b.day} {calendar.month_abbr[b.month]}"
    return f"{a.day}-{b.day} {calendar.month_abbr[b.month]}"


def _first_gap(ranges: list[tuple[str, str]], window: tuple[str, str]) -> tuple[str, str] | None:
    """The first stretch of `window` that none of the (sorted, merged) `ranges` covers."""
    cursor = date.fromisoformat(window[0])
    end = date.fromisoformat(window[1])
    for start, stop in ranges:
        if date.fromisoformat(start) > cursor:
            return cursor.isoformat(), (date.fromisoformat(start) - timedelta(days=1)).isoformat()
        cursor = max(cursor, date.fromisoformat(stop) + timedelta(days=1))
    return (cursor.isoformat(), end.isoformat()) if cursor <= end else None


def _period_windows(
    conn: sqlite3.Connection, month: str, account_id: str | None = None
) -> tuple[dict, dict | None, list | None, list[dict]]:
    """How far the ledger covers `month`, and the like-for-like windows to compare with.

    Returns (period, comparison, previous, note).

    period = {month, start, end, covered_through, partial, counted, short}: start/end are
    the calendar bounds of the month, covered_through is the earliest day any counted
    account is covered to. A month is complete only when every account that has a
    statement touching it is covered to the month's last day, with no hole at its start
    (coverage.py: the printed period when a statement has one, else its payments, run on to
    the month's end when the account's next statement follows). An account with no
    statement touching the month does not hold it back (the books grid shows it as a gap).
    With `account_id`, only that account counts. `short` lists the accounts that are not
    covered to the whole month, each as {account_id, account_label, covered_from,
    covered_through, closed}: `covered_from` is the first day covered when days before it are
    missing (a hole at the start, else None), `covered_through` the day the first stretch
    ends, `closed` true when the account has no later statement and the ledger has since
    moved a month on, so the page can say the statement ends there instead of implying more is
    coming. `counted` is how many accounts the month was judged by.

    The comparison is cut account by account, because a month is covered to a different day
    in each: an account covered to day N is compared with days 1..N of the previous month
    (the whole of it when the account is covered to the month's last day, and never past the
    previous month's last day). It is shown only when EVERY counted account can be compared:
    its statements cover this month from the 1st without a hole, it has a statement before
    this month, and they cover that window of the previous month in full (a covered window
    with no payments is a month of zero). If any account cannot be, there is no comparison
    at all, because a delta over only some of the accounts reads as the whole view's.

    previous = [(account_id, first_day, last_day), ...], one window per account on the
    previous month (common.windows_condition_sql); the figures of this month are the month's
    own, which are over the same accounts and days because no statement covers more than the
    account has payments in. comparison = {month, start, end, uniform}: the previous month,
    `end` the latest window end, `uniform` false when the windows end on different days (the
    page then says "same days for each account"). Both are None when there is no comparison,
    and `note` then says which accounts could not be compared and why, as [{account_label,
    reason}] with the reason phrased to follow the label ("has no statement for 1-20 Oct",
    "was added in November"). The first month of a ledger has nothing before it: no
    comparison and no note.

    The caller decides, from the clock, whether a partial month is really in progress.
    The comparison over covered days is like for like either way.
    """
    first, last = _month_bounds(month)
    first_iso, last_iso = first.isoformat(), last.isoformat()
    every_span = statement_spans(conn)
    spans = every_span if account_id is None else {a: i for a, i in every_span.items() if a == account_id}
    coverage = {}
    for acct, items in spans.items():
        if (found := month_coverage(items, first_iso, last_iso)) is not None:
            coverage[acct] = found
    short_accounts = {
        acct: c for acct, c in coverage.items() if c["through"] < last_iso or c["hole_at_start"]
    }
    through = min((c["through"] for c in coverage.values()), default=last_iso)
    labels = account_labels(conn)
    newest = conn.execute("SELECT MAX(date(txn_date)) FROM transactions").fetchone()[0]
    ledger_moved_on = bool(newest) and newest[:7] > month

    def closed(acct) -> bool:
        return ledger_moved_on and not any(s["start"] > last_iso for s in every_span.get(acct, []))

    period = {
        "month": month,
        "start": first_iso,
        "end": last_iso,
        "covered_through": through,
        "partial": bool(short_accounts),
        # How many accounts the month was judged by (those with a statement touching it).
        "counted": len(coverage),
        "short": sorted(
            (
                {
                    "account_id": acct,
                    "account_label": labels.get(acct, "Other statements"),
                    "covered_from": c["from"] if c["hole_at_start"] else None,
                    "covered_through": c["through"],
                    "closed": closed(acct),
                }
                for acct, c in short_accounts.items()
            ),
            key=lambda item: (item["covered_through"], item["account_label"]),
        ),
    }

    prev_first, prev_last = _month_bounds(_prev_month(month))
    prev_first_iso = prev_first.isoformat()
    ledger_starts_here = not any(s["start"] < first_iso for items in every_span.values() for s in items)
    previous, note = [], []
    for acct, c in sorted(coverage.items(), key=lambda item: (item[0] is None, item[0] or "")):
        reason = None
        if not c["earlier"]:
            reason = f"was added in {calendar.month_name[first.month]}"
        elif c["gap"]:
            reason = f"has no statement for {_days_words(*c['gap'])}"
        else:
            if c["through"] >= last_iso:
                window_end = prev_last
            else:
                window_end = prev_first.replace(day=min(date.fromisoformat(c["through"]).day, prev_last.day))
            window = (prev_first_iso, window_end.isoformat())
            missing = _first_gap(covered_ranges(spans[acct], *window), window)
            if missing:
                reason = f"has no statement for {_days_words(*missing)}"
            else:
                previous.append((acct, *window))
        if reason:
            note.append({"account_label": labels.get(acct, "Other statements"), "reason": reason})
    if note or not previous:
        # No comparison, and nothing to explain at the very start of a ledger or in a month
        # no account has a statement for.
        return period, None, None, [] if ledger_starts_here else note
    ends = {end for _acct, _start, end in previous}
    comparison = {
        "month": _prev_month(month),
        "start": prev_first_iso,
        "end": max(ends),
        "uniform": len(ends) == 1,
    }
    return period, comparison, previous, []


def _is_spend(category: str | None) -> bool:
    """Whether a debit in this category can be paid back as spending. Uncategorized is not
    one: nothing says what an unsorted payment was, so a refund is never taken off it. The
    Uncategorized row therefore always shows the unsorted figure, whatever refunds arrive."""
    category = category or UNCATEGORIZED
    return category not in NON_SPEND_CATEGORIES and category != UNCATEGORIZED


def _merge_merchant_keys(keys: list[str]) -> dict[str, str]:
    """Map each merchant key to a canonical one by word-boundary prefix merge.

    Bank feeds truncate and decorate the same counterparty differently
    (ZOMATO vs ZOMATO LIMITED, ZEPTO vs ZEPTO MARKETPLA). Rather than a
    per-merchant alias list, merge any key that extends another key at a word
    boundary into the shorter key, requiring at least 5 characters so short
    generic prefixes never swallow unrelated merchants.
    """
    canonical: dict[str, str] = {}
    for key in sorted(set(keys), key=len):
        target = key
        for existing in canonical.values():
            if (
                len(existing) >= 5
                and key.startswith(existing)
                and (len(key) == len(existing) or key[len(existing)] == " ")
            ):
                target = existing
                break
        canonical[key] = target
    return canonical


# Memo for spend_offsets, keyed by database file. The computation walks the
# whole ledger (correctness needs the full set of settled credit ids for the
# people ledger), so it can't be scoped to the requested month; instead cache it
# and invalidate on a fingerprint of everything that can change an offset. On the 20,000-row
# synthetic ledger the walk takes about 350 ms and the fingerprint about 30 ms, so the memo
# earns its place: Dashboard + Money Map load back-to-back for the same state, which this
# collapses to one walk. Keyed by db path so distinct databases (notably each
# in-memory test DB) never collide on a coincidentally-equal fingerprint.
_offsets_cache: dict = {}


def _db_identity(conn: sqlite3.Connection) -> str | None:
    """The main database's file path, or None for an in-memory DB (uncacheable:
    many short-lived in-memory DBs would share the None key and collide)."""
    for _seq, name, file in conn.execute("PRAGMA database_list"):
        if name == "main":
            return file or None
    return None


# Everything spend_offsets reads, as (rowid, the columns that decide an offset). Annotations
# carry the category and source (the effective category also reads whether a payment waits on
# a pair, which depends on the payments and on the pairs the user turned down, so those are here
# too), statements carry the account.
_OFFSET_INPUTS = (
    "SELECT rowid, statement_id, txn_date, amount, debit_credit, counterparty_key FROM transactions",
    "SELECT rowid, transaction_id, category, subcategory, source FROM annotations",
    "SELECT rowid, txn_a, txn_b, link_type FROM transaction_links",
    "SELECT rowid, group_id, transaction_id, txn_type FROM transaction_group_members",
    "SELECT rowid, account_id FROM statements",
    # A pair the user said was not one decides whether a payment still waits on a pair.
    "SELECT rowid, txn_a, txn_b FROM transfer_unpaired",
    # A closed month's payments are no candidate, so a close or reopen can end or start a wait.
    "SELECT month FROM month_closes",
)


def _offsets_fingerprint(conn: sqlite3.Connection) -> tuple:
    """Signature of every input to spend_offsets, sensitive to any change visible to this
    connection, whichever connection made it.

    Each request opens its own connection, and a fresh connection always reports
    total_changes 0 and data_version 1, so neither counter can tell one request's ledger
    from the next. The signature is therefore read from the data: a checksum of every row
    that decides an offset (a category re-label that leaves every count unchanged moves it).
    It reads those rows once, which costs a few percent of the walk it saves."""
    checksum = 0
    for query in _OFFSET_INPUTS:
        for row in conn.execute(query):
            checksum = zlib.crc32(repr(tuple(row)).encode(), checksum)
    return (checksum,)


def spend_offsets(conn: sqlite3.Connection) -> tuple[dict, set[str]]:
    """Compute spend offsets across the full ledger (memoized on a ledger fingerprint).

    Which credit nets which debit is decided over the whole ledger, whatever account is
    being looked at: a refund in one account can pay back a purchase in another, and a
    debit's capacity is used up once. An offset is counted in the account of the debit it
    pays back, on the day the credit arrived, in that debit's category: for a link, for each
    debit's share of a group credit, and for a counterparty or amount match. A view of one
    account therefore nets, in each category, the refunds of its own purchases whichever
    account they arrived in, and never shows a negative row for a refund of something it did
    not buy; all accounts together net every credit once, so the accounts' figures add up to
    the figures for all. The credit itself still counts in the In of the account it arrived
    in. Only a credit with a spend category and no debit behind it stays with the credit's
    account. An unsorted debit is never offset (_is_spend). Each view's breakdown closes on
    its Out, because its rows and its "refunds and paybacks" line use the same offsets.

    Returns (category_offsets, used_credit_ids):
    - category_offsets: {(credit_date, category, debit_account_id): amount} for offsets
      attributable to a spend category, landing on the day the credit arrived
      (sum them over any window with _offsets_in_windows). A credit attributable to no
      category nets nothing; it still shows up in the verdict's cash view as money in.
    - used_credit_ids: credit transactions consumed as offsets, so other
      panels (the people ledger) can avoid counting a settled share twice.
    """
    db_id = _db_identity(conn)
    fingerprint = _offsets_fingerprint(conn)
    cached = _offsets_cache.get(db_id) if db_id is not None else None
    if cached is not None and cached[0] == fingerprint:
        cached_offsets, cached_ids = cached[1]
        # Hand back copies so callers can't mutate the memo.
        return dict(cached_offsets), set(cached_ids)
    category_offsets: dict[tuple[str, str, str | None], float] = defaultdict(float)
    used_credit_ids: set[str] = set()

    # Remaining offsettable amount per debit id, seeded lazily with the debit
    # amount. Every offset attributed to a specific debit consumes capacity so
    # the debit is never netted below zero across mechanisms.
    remaining: dict[str, float] = {}

    def _capacity(debit_id: str, debit_amount: float) -> float:
        return remaining.setdefault(debit_id, debit_amount)

    def _consume(debit_id: str, debit_amount: float, credit_amount: float) -> float:
        take = min(credit_amount, max(_capacity(debit_id, debit_amount), 0.0))
        remaining[debit_id] -= take
        return take

    # 1. Explicit links: a refund/reimbursement/split credit against a debit.
    link_rows = conn.execute(
        f"""
        SELECT l.link_type,
               ta.id AS a_id, ta.debit_credit AS a_dc, ta.amount AS a_amount,
               date(ta.txn_date) AS a_date, {effective_category_sql("aa", "ta")} AS a_category,
               (SELECT account_id FROM statements WHERE id = ta.statement_id) AS a_account,
               tb.id AS b_id, tb.debit_credit AS b_dc, tb.amount AS b_amount,
               date(tb.txn_date) AS b_date, {effective_category_sql("ab", "tb")} AS b_category,
               (SELECT account_id FROM statements WHERE id = tb.statement_id) AS b_account
        FROM transaction_links l
        JOIN transactions ta ON ta.id = l.txn_a
        JOIN transactions tb ON tb.id = l.txn_b
        LEFT JOIN annotations aa ON aa.transaction_id = ta.id
        LEFT JOIN annotations ab ON ab.transaction_id = tb.id
        WHERE l.link_type IN ('split', 'reimbursement', 'refund')
        """
    ).fetchall()
    for row in link_rows:
        if row["a_dc"] == "credit" and row["b_dc"] == "debit":
            credit, debit = ("a", "b")
        elif row["b_dc"] == "credit" and row["a_dc"] == "debit":
            credit, debit = ("b", "a")
        else:
            continue
        used_credit_ids.add(row[f"{credit}_id"])
        amount = _consume(
            row[f"{debit}_id"], row[f"{debit}_amount"], row[f"{credit}_amount"]
        )
        if amount <= 0:
            continue
        debit_category = row[f"{debit}_category"]
        if _is_spend(debit_category):
            category_offsets[
                (row[f"{credit}_date"], debit_category, row[f"{debit}_account"])
            ] += amount

    # 2. Group credits: shares friends paid back inside an expense group,
    #    allocated pro rata across the group's spend debits.
    member_rows = conn.execute(
        f"""
        SELECT gm.group_id, gm.txn_type, t.id, t.amount, t.debit_credit,
               date(t.txn_date) AS credit_date, {effective_category_sql("a")} AS category,
               (SELECT account_id FROM statements WHERE id = t.statement_id) AS account_id
        FROM transaction_group_members gm
        JOIN transactions t ON t.id = gm.transaction_id
        LEFT JOIN annotations a ON a.transaction_id = t.id
        """
    ).fetchall()
    groups: dict[str, list[sqlite3.Row]] = defaultdict(list)
    for row in member_rows:
        groups[row["group_id"]].append(row)
    for members in groups.values():
        spend_debits = [
            m for m in members
            if m["debit_credit"] == "debit" and _is_spend(m["category"])
        ]
        credits = [
            m for m in members
            if m["debit_credit"] == "credit" and m["txn_type"] in OFFSET_TYPES
        ]
        for cred in credits:
            used_credit_ids.add(cred["id"])
            if not spend_debits:
                continue
            # Allocate against remaining capacity so shares plus a later
            # refund can't offset the same debit twice. Anything beyond the
            # group's remaining capacity is money owed onward, not spend
            # coming back, so it nets nothing.
            capacities = [
                (deb, max(_capacity(deb["id"], deb["amount"]), 0.0))
                for deb in spend_debits
            ]
            total_capacity = sum(cap for _, cap in capacities)
            if total_capacity <= 0:
                continue
            attributable = min(cred["amount"], total_capacity)
            for deb, cap in capacities:
                if cap <= 0:
                    continue
                share = attributable * cap / total_capacity
                remaining[deb["id"]] -= share
                category_offsets[
                    (cred["credit_date"], deb["category"], deb["account_id"])
                ] += share

    # 3. Unlinked credits nobody grouped or linked. A credit annotated with a
    #    spend category nets that category directly - the label already
    #    asserts it is money coming back for spending. An unsorted credit
    #    (Uncategorized) asserts nothing, so it never offsets spend. Income > Refund
    #    credits are attributed to the category of the most recent debit from
    #    the same counterparty when one exists, else to the most recent spend
    #    debit of the exact same amount (capped at that debit's remaining
    #    capacity - a fully-shared charge refunded after cancellation nets
    #    only the user's own share); otherwise the credit nets nothing and
    #    the verdict's cash view already counts it as money in.
    placeholders = ",".join("?" for _ in NON_SPEND_CATEGORIES)
    credit_rows = conn.execute(
        f"""
        SELECT t.id, t.amount, t.counterparty_key, t.txn_date,
               date(t.txn_date) AS credit_date, a.category,
               (SELECT account_id FROM statements WHERE id = t.statement_id) AS account_id
        FROM transactions t
        JOIN annotations a ON a.transaction_id = t.id
        WHERE t.debit_credit = 'credit'
          AND ((a.category = 'Income' AND a.subcategory = 'Refund')
               OR a.category NOT IN ({placeholders}))
          AND NOT {unsorted_sql("a")}
        ORDER BY t.txn_date, t.rowid
        """,
        NON_SPEND_CATEGORIES,
    ).fetchall()
    for row in credit_rows:
        if row["id"] in used_credit_ids:
            continue
        used_credit_ids.add(row["id"])
        if row["category"] != "Income":
            category_offsets[(row["credit_date"], row["category"], row["account_id"])] += row["amount"]
            continue
        if row["counterparty_key"]:
            # The payee's earlier debits with capacity left, newest first (an unlabelled payment
            # counts as not sorted). The refund is for the one of exactly its amount, else the newest.
            candidates = [
                d for d in conn.execute(
                    f"""
                    SELECT t.id, t.amount, {effective_category_sql("a")} AS category,
                           (SELECT account_id FROM statements WHERE id = t.statement_id) AS account_id
                    FROM transactions t
                    LEFT JOIN annotations a ON a.transaction_id = t.id
                    WHERE t.debit_credit = 'debit' AND t.counterparty_key = ?
                      AND t.txn_date <= ?
                    ORDER BY t.txn_date DESC, t.rowid DESC
                    """,
                    (row["counterparty_key"], row["txn_date"]),
                )
                if _capacity(d["id"], d["amount"]) > 0
            ]
            match = next((d for d in candidates if d["amount"] == row["amount"]), candidates[0] if candidates else None)
            if match and match["category"] == UNCATEGORIZED:
                # The debit this refund is for is not sorted: nothing says what it was, so the
                # refund nets nothing until it is (and is not guessed onto an older one).
                continue
            if match and _is_spend(match["category"]):
                take = _consume(match["id"], match["amount"], row["amount"])
                if take > 0:
                    category_offsets[(row["credit_date"], match["category"], match["account_id"])] += take
                continue
        amount_match = conn.execute(
            f"""
            SELECT t.id, t.amount, {effective_category_sql("a")} AS category,
                   (SELECT account_id FROM statements WHERE id = t.statement_id) AS account_id
            FROM transactions t
            LEFT JOIN annotations a ON a.transaction_id = t.id
            WHERE t.debit_credit = 'debit' AND t.amount = ?
              AND t.txn_date <= ? AND t.txn_date >= date(?, '-60 days')
              AND {effective_category_sql("a")} NOT IN ({placeholders})
            ORDER BY t.txn_date DESC LIMIT 1
            """,
            (row["amount"], row["txn_date"], row["txn_date"], *NON_SPEND_CATEGORIES),
        ).fetchone()
        if amount_match and amount_match["category"] != UNCATEGORIZED:
            take = _consume(amount_match["id"], amount_match["amount"], row["amount"])
            if take > 0:
                category_offsets[(row["credit_date"], amount_match["category"], amount_match["account_id"])] += take

    result = (dict(category_offsets), used_credit_ids)
    if db_id is not None:
        _offsets_cache[db_id] = (fingerprint, result)
    # Return copies so a caller mutating its result can't corrupt the memo.
    return dict(result[0]), set(result[1])


def _offsets_in_windows(cat_offsets: dict, windows: list[tuple[str | None, str, str]]) -> dict[str, float]:
    """Offsets that count in the windows (common.windows_condition_sql's), summed per category.
    An offset counts in a window when its credit arrived in the window's days and it is
    taken off a debit of the window's account."""
    out: dict[str, float] = defaultdict(float)
    for (credit_date, category, debit_account), amount in cat_offsets.items():
        for window_account, start, end in windows:
            if start <= credit_date <= end and window_account in (ALL_ACCOUNTS, debit_account):
                out[category] += amount
                break
    return out


def cash_verdict(conn: sqlite3.Connection, windows: list[tuple[str | None, str, str]]) -> dict:
    """Cash-view tiles over the payments in `windows` (common.windows_condition_sql: one
    month of one account or of all, or the per-account windows of a comparison); see the
    module docstring for the model.

    No linking, netting or heuristics feed these numbers, so a missed
    reimbursement can never make the tiles contradict each other - a friend's
    unmatched payback simply shows up inside In (and other_in, or unsorted_in while unsorted).
    """
    excluded = ",".join("?" for _ in OUT_EXCLUDED_CATEGORIES)
    condition, condition_params = windows_condition_sql(windows)
    row = conn.execute(
        f"""
        SELECT
          COALESCE(SUM(CASE WHEN t.debit_credit = 'credit'
              AND cat != 'Self Transfers'
              AND NOT (cat = 'Income' AND COALESCE(sub, '') = 'Opening Balance')
              THEN t.amount END), 0) AS money_in,
          COALESCE(SUM(CASE WHEN t.debit_credit = 'credit' AND cat = 'Income'
              AND COALESCE(sub, '') NOT IN ('Refund', 'Opening Balance')
              THEN t.amount END), 0) AS earned,
          COALESCE(SUM(CASE WHEN t.debit_credit = 'credit' AND cat = '{UNCATEGORIZED}'
              THEN t.amount END), 0) AS unsorted_in,
          COALESCE(SUM(CASE WHEN t.debit_credit = 'debit'
              AND cat NOT IN ({excluded})
              THEN t.amount END), 0) AS money_out,
          COALESCE(SUM(CASE WHEN t.debit_credit = 'debit' AND cat = 'Investments'
              THEN t.amount END), 0) AS invested
        FROM (
          SELECT t.debit_credit, t.amount,
                 {effective_category_sql("a")} AS cat,
                 {effective_subcategory_sql("a")} AS sub
          FROM transactions t
          LEFT JOIN annotations a ON a.transaction_id = t.id
          WHERE {condition}
        ) t
        """,
        (*OUT_EXCLUDED_CATEGORIES, *condition_params),
    ).fetchone()
    money_in, money_out = row["money_in"], row["money_out"]
    invested = row["invested"]
    kept = money_in - money_out - invested
    return {
        "money_in": round(money_in, 2),
        "money_out": round(money_out, 2),
        "invested": round(invested, 2),
        "kept": round(kept, 2),
        "kept_rate": round(kept / money_in, 4) if money_in > 0 else None,
        "earned": round(row["earned"], 2),
        # Credits sorted into something other than earned income (refunds, paybacks),
        # and credits not sorted at all: In never calls the second kind a refund.
        "unsorted_in": round(row["unsorted_in"], 2),
        "other_in": round(money_in - row["earned"] - row["unsorted_in"], 2),
    }


def spend_by_category(
    conn: sqlite3.Connection, windows: list[tuple[str | None, str, str]], cat_offsets: dict
) -> dict[str, dict]:
    """Net spend per category over the payments in `windows`, with a subcategory drill-down."""
    placeholders = ",".join("?" for _ in NON_SPEND_CATEGORIES)
    condition, condition_params = windows_condition_sql(windows)
    rows = conn.execute(
        f"""
        SELECT category, subcategory, COUNT(*) AS n, SUM(amount) AS total
        FROM (
          SELECT {effective_category_sql("a")} AS category,
                 {effective_subcategory_sql("a")} AS subcategory, t.amount
          FROM transactions t
          LEFT JOIN annotations a ON a.transaction_id = t.id
          WHERE t.debit_credit = 'debit' AND {condition}
        )
        WHERE category NOT IN ({placeholders})
        GROUP BY 1, 2
        """,
        (*condition_params, *NON_SPEND_CATEGORIES),
    ).fetchall()
    categories: dict[str, dict] = {}
    for row in rows:
        cat = categories.setdefault(
            row["category"],
            {"gross": 0.0, "count": 0, "subcategories": defaultdict(lambda: {"total": 0.0, "count": 0})},
        )
        cat["gross"] += row["total"]
        cat["count"] += row["n"]
        sub = cat["subcategories"][row["subcategory"] or "Other"]
        sub["total"] += row["total"]
        sub["count"] += row["n"]
    # Offsets can land in a window where the category had no debit (e.g. a
    # refund arriving a month later); surface those as negative-net rows.
    offsets = _offsets_in_windows(cat_offsets, windows)
    for category in offsets:
        if category not in categories:
            categories[category] = {
                "gross": 0.0, "count": 0,
                "subcategories": defaultdict(lambda: {"total": 0.0, "count": 0}),
            }
    for category, data in categories.items():
        # Round gross and net first and derive offsets from them, so the three
        # always add up to the cent and the rows can reconcile to Out exactly.
        gross = round(data["gross"], 2)
        net = round(data["gross"] - offsets.get(category, 0.0), 2)
        data["gross"] = gross
        data["net"] = net
        data["offsets"] = round(gross - net, 2)
        data["subcategories"] = sorted(
            (
                {"name": name, "total": round(s["total"], 2), "count": s["count"]}
                for name, s in data["subcategories"].items()
            ),
            key=lambda s: -s["total"],
        )
    return categories


def out_breakdown(
    conn: sqlite3.Connection, start: str, end: str, categories: dict[str, dict], money_out: float,
    account_id: str | None = None,
) -> dict:
    """The rows that, listed after the category rows, make the breakdown sum to Out.

    Out is gross cash that left (minus Self Transfers and Investments); the
    category rows are net spend. So Out = sum(net) + offsets counted in the
    window + Transfers debits (people and ATM) + any other debit no category
    row covers (Income-labelled debits). Each extra appears only when non-zero.
    `total` is Out itself (the verdict's figure, not a sum of these rows), so
    a test and the UI can check the list closes on it.
    """
    scope, scope_params = account_scope_sql(account_id)

    def debits(names: tuple[str, ...]) -> tuple[int, float]:
        marks = ",".join("?" for _ in names)
        row = conn.execute(
            f"""
            SELECT COUNT(*) AS n, COALESCE(SUM(t.amount), 0) AS total
            FROM transactions t
            LEFT JOIN annotations a ON a.transaction_id = t.id
            WHERE t.debit_credit = 'debit' AND date(t.txn_date) BETWEEN ? AND ?{scope}
              AND {effective_category_sql("a")} IN ({marks})
            """,
            (start, end, *scope_params, *names),
        ).fetchone()
        return row["n"], round(row["total"], 2)

    extras = []
    count, total = debits(EXTRA_ROWS["transfers"])
    if total:
        extras.append({"key": "transfers", "label": "Transfers and cash", "total": total, "count": count})
    paid_back = round(sum(c["offsets"] for c in categories.values()), 2)
    if paid_back:
        extras.append({"key": "paid_back", "label": "Refunds and paybacks taken off the rows above", "total": paid_back, "count": None})
    count, total = debits(EXTRA_ROWS["other"])
    if total:
        extras.append({"key": "other", "label": "Other money out", "total": total, "count": count})
    return {"total": money_out, "extras": extras}


def _alike_amounts(charges: list[sqlite3.Row]) -> list[list[sqlite3.Row]]:
    """One payee's charges cut into units of about the same amount (recurring_charges),
    each in the order it was given."""
    cents = [round(c["charged"] * 100) for c in charges]
    unit_of: dict[int, int] = {}
    for amount, _count in sorted(Counter(cents).items(), key=lambda kv: (-kv[1], kv[0])):
        if amount not in unit_of:
            for other in set(cents):
                if other not in unit_of and abs(other - amount) * 100 <= abs(amount):
                    unit_of[other] = amount
    units: dict[int, list[sqlite3.Row]] = defaultdict(list)
    for charge, amount in zip(charges, cents, strict=True):
        units[unit_of[amount]].append(charge)
    return list(units.values())


def payee_charges(
    conn: sqlite3.Connection, groups: PayeeGroups, account_id: str | None = None, through: str | None = None
) -> dict[str, list[sqlite3.Row]]:
    """The payments a commitment can be made of, by payee, oldest first: debits that are not
    transfers, up to the day `through` when one is given."""
    scope, scope_params = account_scope_sql(account_id)
    if through:
        scope, scope_params = f"{scope} AND date(t.txn_date) <= ?", (*scope_params, through)
    rows = conn.execute(
        f"""
        SELECT id, charged, txn_date, month, category, statement_id
        FROM (
          SELECT t.id, t.amount AS charged, t.txn_date, strftime('%Y-%m', t.txn_date) AS month,
                 t.statement_id,
                 CASE WHEN {waiting_on_pair_sql("a")} THEN '{UNCATEGORIZED}' ELSE a.category END AS category
          FROM transactions t
          LEFT JOIN annotations a ON a.transaction_id = t.id
          WHERE t.debit_credit = 'debit'{scope}
        )
        WHERE COALESCE(category, '') NOT IN ('Transfers', 'Self Transfers')
        ORDER BY txn_date
        """,
        scope_params,
    ).fetchall()
    payees: dict[str, list[sqlite3.Row]] = defaultdict(list)
    for row in rows:
        if key := groups.keys.get(row["id"]):
            payees[key].append(row)
    return payees


def recurring_charges(
    conn: sqlite3.Connection, latest_date: str, account_id: str | None = None, month: str | None = None,
    groups: PayeeGroups | None = None, through: str | None = None,
) -> list[dict]:
    """Detect committed money: charges of about the same amount to the same payee
    (payee.payee_groups, by any way of paying) across months (SIPs, subscriptions, rent).

    A payee's amounts form units: the amount charged most often takes every amount within
    1% of it, then the next one left does the same. So a price that wobbles by a cent is one
    charge, and two plans at clearly different prices stay two.
    `amount` is the unit's last charge as it was made; every screen reads it from here.
    A unit is recurring when it shows up in 3+
    months covering at least 60% of its span, or in 2+ months for categories
    that are commitments by definition (Subscriptions, Investments). Units
    charged more than ~1.5 times per active month are habitual spending at a
    fixed price point (canteens, metro fares), not commitments, and are dropped.
    With an account, only its payments are looked at and `latest_date` is its newest.

    `month` adds what the month page marks: `paid_on`, the day this unit was paid in that
    month (None while it is still to come), and `usual_day`, the day of the month it
    usually falls on, so a row can say "paid 3 Nov" or "expected around the 25th". It also
    adds `charged_instead`, {amount, date}: when the unit was not paid in that month and the
    payee's charges of the month that are in no other row are all one other amount, what that
    was and the first day it was charged. It claims no reason and moves no figure.

    `through` asks as of an earlier day: only charges up to it are read, and `latest_date`
    is then the newest payment up to it.
    """
    groups = groups or payee_groups(conn)
    payees = payee_charges(conn, groups, account_id, through)
    return [item for item, _charges in recurring_units(payees, groups, latest_date, month)]


def recurring_units(
    payees: dict[str, list[sqlite3.Row]], groups: PayeeGroups, latest_date: str, month: str | None = None
) -> list[tuple[dict, list[sqlite3.Row]]]:
    """recurring_charges' rows, each with the charges (of payee_charges) it is made of."""
    units = [(key, charges) for key, mine in payees.items() for charges in _alike_amounts(mine)]

    def month_index(month: str) -> int:
        return int(month[:4]) * 12 + int(month[5:7])

    items = []
    # Labelled by payee, the way the Ledger names it: a rename of one payment
    # changes nothing here, a rename of the payee changes this label and not the row.
    for key, charges in units:
        months_seen = sorted({c["month"] for c in charges})
        span = month_index(months_seen[-1]) - month_index(months_seen[0]) + 1
        coverage = len(months_seen) / span
        per_month = len(charges) / len(months_seen)
        category = charges[-1]["category"]
        is_commitment_category = category in COMMITMENT_CATEGORIES
        qualifies = per_month <= HABIT_PER_MONTH and (
            (len(months_seen) >= 3 and coverage >= 0.6)
            or (len(months_seen) >= 2 and is_commitment_category)
        )
        if not qualifies:
            continue
        dates = [c["txn_date"] for c in charges]
        gaps = [
            (_days_between(dates[i - 1], dates[i]))
            for i in range(1, len(dates))
        ]
        last_date = dates[-1]
        items.append(({
            "name": groups.labels[key],
            # The grouping key, for the drill to the payments this row adds up.
            "keys": [key],
            "category": category,
            "amount": charges[-1]["charged"],
            "months_seen": len(months_seen),
            "months_span": span,
            "cadence": "monthly" if gaps and 25 <= median(gaps) <= 35 else "irregular",
            "last_date": last_date,
            "paid_on": next((d for d in dates if month and d[:7] == month), None),
            "usual_day": int(median(int(d[8:10]) for d in dates)),
            "active": _days_between(last_date, latest_date) <= STOPPED_AFTER_DAYS,
        }, charges))
    if month:
        for item, _charges in items:
            key = item["keys"][0]
            listed = {c["id"] for i, mine in items if i["keys"] == [key] for c in mine}
            left = [c for c in payees[key] if c["month"] == month and c["id"] not in listed]
            item["charged_instead"] = None
            if item["paid_on"] is None and len({round(c["charged"] * 100) for c in left}) == 1:
                first = min(left, key=lambda c: c["txn_date"])
                item["charged_instead"] = {"amount": first["charged"], "date": first["txn_date"][:10]}
    items.sort(key=lambda i: -i[0]["amount"])
    return items


def _recurring_summary(items: list[dict]) -> dict:
    """The one monthly-committed figure: active items billed monthly."""
    monthly = [i for i in items if i["active"] and i["cadence"] == "monthly"]
    return {"monthly_total": round(sum(i["amount"] for i in monthly), 2), "count": len(monthly)}


def _days_between(earlier: str, later: str) -> int:
    d1 = date.fromisoformat(earlier[:10])
    d2 = date.fromisoformat(later[:10])
    return (d2 - d1).days


def _unexplained(conn: sqlite3.Connection, start: str, end: str, account_id: str | None = None) -> dict:
    """Debits in [start, end] that are not sorted (common.unsorted_sql)."""
    scope, scope_params = account_scope_sql(account_id)
    row = conn.execute(
        f"""
        SELECT COUNT(*) AS n, COALESCE(SUM(t.amount), 0) AS total
        FROM transactions t
        LEFT JOIN annotations a ON a.transaction_id = t.id
        WHERE t.debit_credit = 'debit' AND date(t.txn_date) BETWEEN ? AND ?{scope}
          AND {unsorted_sql("a")}
        """,
        (start, end, *scope_params),
    ).fetchone()
    return {"count": row["n"], "total": round(row["total"], 2)}


def _daily_out(conn: sqlite3.Connection, windows: list[tuple[str | None, str, str]]) -> dict[int, float]:
    """Out per day of the month over `windows`: the verdict's own definition of Out, cut by day."""
    excluded = ",".join("?" for _ in OUT_EXCLUDED_CATEGORIES)
    condition, condition_params = windows_condition_sql(windows)
    rows = conn.execute(
        f"""
        SELECT day, SUM(amount) AS total FROM (
          SELECT CAST(strftime('%d', t.txn_date) AS INTEGER) AS day, t.amount,
                 {effective_category_sql("a")} AS cat
          FROM transactions t
          LEFT JOIN annotations a ON a.transaction_id = t.id
          WHERE t.debit_credit = 'debit' AND {condition}
        ) WHERE cat NOT IN ({excluded}) GROUP BY day
        """,
        (*condition_params, *OUT_EXCLUDED_CATEGORIES),
    ).fetchall()
    return {r["day"]: r["total"] for r in rows}


def _cumulative(by_day: dict[int, float], days: int) -> list[float]:
    total, series = 0.0, []
    for day in range(1, days + 1):
        total += by_day.get(day, 0.0)
        series.append(round(total, 2))
    return series


def top_merchants(
    conn: sqlite3.Connection, start: str, end: str, account_id: str | None = None, *,
    categories: tuple[str, ...] | None = None, by: str = "total", limit: int = 10, groups: PayeeGroups | None = None,
) -> list[dict]:
    """Top merchants for [start, end] on canonical keys, with count and avg ticket: of all
    spending, or of the payments in `categories`; ranked by `by` ("total" or "count")."""
    names = categories or NON_SPEND_CATEGORIES
    placeholders = ",".join("?" for _ in names)
    membership = "IN" if categories else "NOT IN"
    scope, scope_params = account_scope_sql(account_id)
    rows = conn.execute(
        f"""
        SELECT t.id, t.amount
        FROM transactions t
        LEFT JOIN annotations a ON a.transaction_id = t.id
        WHERE t.debit_credit = 'debit' AND date(t.txn_date) BETWEEN ? AND ?{scope}
          AND {effective_category_sql("a")} {membership} ({placeholders})
        """,
        (start, end, *scope_params, *names),
    ).fetchall()
    groups = groups or payee_groups(conn)
    paid = [(groups.keys[r["id"]], r["amount"]) for r in rows if r["id"] in groups.keys]
    canonical = _merge_merchant_keys([key.upper() for key, _amount in paid])
    agg: dict[str, dict] = defaultdict(lambda: {"total": 0.0, "count": 0, "names": Counter(), "keys": set()})
    for key, amount in paid:
        entry = agg[canonical[key.upper()]]
        entry["total"] += amount
        entry["count"] += 1
        entry["keys"].add(key.upper())
        # The payee's name as the Ledger shows it.
        entry["names"][groups.labels[key]] += 1
    items = [
        {
            "name": min(entry["names"].items(), key=lambda kv: (-kv[1], kv[0]))[0],
            "keys": sorted(entry["keys"]),
            "total": round(entry["total"], 2),
            "count": entry["count"],
            "avg": round(entry["total"] / entry["count"], 2),
        }
        for entry in agg.values()
    ]
    items.sort(key=lambda i: (-i[by], -i["total"], i["name"]))
    return items[:limit]


def guesses_in(
    conn: sqlite3.Connection, start: str, end: str, account_id: str | None = None, *, closed_months: bool = False
) -> tuple[dict, dict[str, float]]:
    """The best guesses dated in [start, end]: {count, set_aside, money_out} and the
    guessed debits per category. `count` is every guess of either direction, `set_aside`
    how many of those were skipped, `money_out` the debits among them that count in Out.
    `closed_months` takes in the guesses of closed months too (guess_condition)."""
    condition, params = guess_condition(get_confidence_threshold(conn), closed_months=closed_months)
    scope, scope_params = account_scope_sql(account_id)
    rows = conn.execute(
        f"""
        SELECT t.debit_credit, a.category, COUNT(*) AS n, SUM(t.amount) AS total,
               SUM(t.review_snoozed_at IS NOT NULL) AS set_aside
        FROM transactions t
        LEFT JOIN annotations a ON a.transaction_id = t.id
        WHERE date(t.txn_date) BETWEEN ? AND ?{scope} AND {condition}
        GROUP BY 1, 2
        """,
        (start, end, *scope_params, *params),
    ).fetchall()
    by_category = {r["category"]: r["total"] for r in rows if r["debit_credit"] == "debit"}
    money_out = sum((t for name, t in by_category.items() if name not in OUT_EXCLUDED_CATEGORIES), 0.0)
    summary = {
        "count": sum(r["n"] for r in rows),
        "set_aside": sum(r["set_aside"] for r in rows),
        "money_out": round(money_out, 2),
    }
    return summary, by_category


def mark_guesses(categories: list[dict], breakdown: dict, guessed: dict[str, float]) -> None:
    """Say which part of each breakdown row is a guess. A category row shows its net, so
    refunds and paybacks come off the confirmed spending first: the guessed part is the
    guessed payments in full, but never more than the row (and nothing of a row at or
    below zero). The rows outside the categories are gross, so theirs is exact; the
    refunds line is never a guess. The rows' guesses therefore add up to
    guesses.money_out, or to less when a refund ate into a guessed payment's row."""
    for row in categories:
        row["guess"] = round(max(min(guessed.get(row["category"], 0.0), row["net"]), 0.0), 2)
    for extra in breakdown["extras"]:
        extra["guess"] = round(sum((guessed.get(name, 0.0) for name in EXTRA_ROWS[extra["key"]]), 0.0), 2)


def _pace(
    conn: sqlite3.Connection, month: str, period: dict, previous_windows: list | None, account_id: str | None
) -> dict:
    """Cumulative Out by day of the month against the previous month's, for the pace chart.

    `current` runs from day 1 to `through`: the last day the statements cover, or the day of the
    last payment of the month when that is later, so it always ends at the verdict's Out.
    `previous` is built from the same windows as the strip's comparison (each account over the
    days it is compared on), so the grey line ends where the strip's previous Went out does.
    It is None whenever the strip has no comparison."""
    scope = account_id or ALL_ACCOUNTS
    _first, last = _month_bounds(month)
    through = max(
        int(period["covered_through"][8:10]) if period["covered_through"][:7] == month else 1,
        1,
    )
    current_by_day = _daily_out(conn, [(scope, period["start"], period["end"])])
    through = max([through, *current_by_day])
    previous = None
    if previous_windows:
        days = max(int(end[8:10]) for _scope, _start, end in previous_windows)
        previous = _cumulative(_daily_out(conn, previous_windows), days)
    return {
        "days": last.day,
        "through": through,
        "current": _cumulative(current_by_day, through),
        "previous": previous,
    }


def _kept_trend(conn: sqlite3.Connection, months: list[str], account_id: str | None) -> list[dict]:
    """Kept in each month of the ledger (the verdict's own figure), oldest first."""
    scope = account_id or ALL_ACCOUNTS
    trend = []
    for month in months:
        first, last = _month_bounds(month)
        verdict = cash_verdict(conn, [(scope, first.isoformat(), last.isoformat())])
        # `partial`: the statements stop before the month does, so this Kept is a month so far.
        partial = _period_windows(conn, month, account_id)[0]["partial"]
        trend.append({"month": month, "kept": verdict["kept"], "money_in": verdict["money_in"], "partial": partial})
    return trend


def summarize_insights(
    conn: sqlite3.Connection, month: str | None = None, account_id: str | None = None
) -> dict:
    """Every figure of the Dashboard and Money Map for one month, over all accounts or
    over one account's payments (`account_id`). One set of definitions either way, so
    the identities (the breakdown sums to Out, Kept = In - Out - Invested, the recurring
    header equals its rows, a drill-through totals the figure it was clicked from) hold
    for each account and for all. `months` is always the ledger's: the period is shared,
    and an account with no payments in a month reads as an empty month, not a missing one."""
    months = payment_months(conn)
    if not months:
        return {"months": [], "month": None}
    if month is None or month not in months:
        month = months[-1]
    prev = _prev_month(month)
    period, comparison, previous_windows, comparison_note = _period_windows(conn, month, account_id)
    start, end = period["start"], period["end"]
    whole = [(account_id or ALL_ACCOUNTS, start, end)]

    cat_offsets, _settled = spend_offsets(conn)

    current = spend_by_category(conn, whole, cat_offsets)
    # What the deltas measure: this month against the previous month's same days of the same
    # accounts. Every account in the view is compared or the view has no comparison at all, so
    # this month's own figures are the other side of every delta.
    previous = spend_by_category(conn, previous_windows, cat_offsets) if previous_windows else None

    categories = [
        {
            "category": name,
            "gross": data["gross"],
            "net": data["net"],
            "offsets": data["offsets"],
            "count": data["count"],
            "prev_net": previous.get(name, {}).get("net", 0.0) if previous is not None else None,
            "delta": (
                round(data["net"] - previous.get(name, {}).get("net", 0.0), 2)
                if previous is not None else None
            ),
            "subcategories": data["subcategories"],
        }
        for name, data in current.items()
    ]
    categories.sort(key=lambda c: -c["net"])

    scope, scope_params = account_scope_sql(account_id)
    latest_date = conn.execute(
        f"SELECT MAX(t.txn_date) FROM transactions t WHERE 1 = 1{scope}", scope_params
    ).fetchone()[0]
    verdict = cash_verdict(conn, whole)
    groups = payee_groups(conn)
    recurring = recurring_charges(conn, latest_date, account_id, month, groups) if latest_date else []
    breakdown = out_breakdown(conn, start, end, current, verdict["money_out"], account_id)
    guesses, guessed = guesses_in(conn, start, end, account_id)
    mark_guesses(categories, breakdown, guessed)

    return {
        "month": month,
        "prev_month": prev,
        "months": months,
        "period": period,
        "comparison": comparison,
        "comparison_note": comparison_note,
        "verdict": {
            **verdict,
            # The previous month over the accounts and days the comparison covers; a tile's
            # delta is the tile minus this.
            "prev": cash_verdict(conn, previous_windows) if previous_windows else None,
        },
        "categories": categories,
        "breakdown": breakdown,
        "guesses": guesses,
        "recurring": recurring,
        "recurring_summary": _recurring_summary(recurring),
        "merchants": top_merchants(conn, start, end, account_id, groups=groups),
        "pace": _pace(conn, month, period, previous_windows, account_id),
        "kept_trend": _kept_trend(conn, months, account_id),
        "unexplained": _unexplained(conn, start, end, account_id),
    }


def summarize_months(
    conn: sqlite3.Connection, months: list[tuple[str, str, str]], account_id: str | None = None
) -> list[dict]:
    """[{month, verdict, categories: {name: net}}] for each (month, first day, last day),
    by the definitions a month's and a stretch's figures have."""
    cat_offsets, _settled = spend_offsets(conn)
    out = []
    for month, first, last in months:
        windows = [(account_id or ALL_ACCOUNTS, first, last)]
        spent = spend_by_category(conn, windows, cat_offsets)
        out.append({
            "month": month,
            "verdict": cash_verdict(conn, windows),
            "categories": {name: data["net"] for name, data in sorted(spent.items(), key=lambda c: -c[1]["net"])},
        })
    return out


def summarize_days(
    conn: sqlite3.Connection, start: str, end: str, account_id: str | None = None
) -> dict:
    """The money figures of any stretch of days (a financial year, a quarter), by the same
    definitions as a month's: {verdict, categories, breakdown, unexplained}. The figures of
    consecutive stretches add up to the figures of the whole. There is no comparison, pace or
    trend: those belong to a month."""
    cat_offsets, _settled = spend_offsets(conn)
    windows = [(account_id or ALL_ACCOUNTS, start, end)]
    verdict = cash_verdict(conn, windows)
    found = spend_by_category(conn, windows, cat_offsets)
    return {
        "verdict": verdict,
        "categories": sorted(
            ({"category": name, **data} for name, data in found.items()), key=lambda c: -c["net"]
        ),
        "breakdown": out_breakdown(conn, start, end, found, verdict["money_out"], account_id),
        "unexplained": _unexplained(conn, start, end, account_id),
    }
