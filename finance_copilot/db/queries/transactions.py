"""Read/write helpers for the transactions table and related listing filters."""
from __future__ import annotations

import json
import sqlite3
from collections.abc import Iterable, Sequence

from finance_copilot.db.connection import fold
from finance_copilot.db.queries.common import (
    UNCATEGORIZED,
    account_condition_sql,
    effective_category_sql,
    effective_subcategory_sql,
    unsorted_sql,
    waiting_on_pair_sql,
)
from finance_copilot.db.queries.embeddings import delete_embeddings
from finance_copilot.db.queries.payee import payee_groups, payee_labels
from finance_copilot.db.queries.transfers import (
    move_pair_to_survivor,
    release_transfers,
    repoint_unpairings,
)
from finance_copilot.models.transaction import Statement, Transaction, TxnRow
from finance_copilot.pipeline.sources import USER_LABEL_SOURCES


def insert_statement(conn: sqlite3.Connection, statement: Statement) -> None:
    """Insert a statement row; silently skips if it already exists (idempotent)."""
    conn.execute(
        """
        INSERT OR IGNORE INTO statements
            (id, bank_name, parser_version, statement_month, period_start, period_end,
             file_sha256, opening_balance, closing_balance, account_ref,
             account_id, printed_start, printed_end,
             rows_in_file, rows_added, balance_checked, balance_consistent)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (statement.id, statement.bank_name, statement.parser_version,
         statement.statement_month,
         statement.period_start.isoformat() if statement.period_start else None,
         statement.period_end.isoformat() if statement.period_end else None,
         statement.file_sha256, statement.opening_balance, statement.closing_balance,
         statement.account_ref, statement.account_id,
         statement.printed_start.isoformat() if statement.printed_start else None,
         statement.printed_end.isoformat() if statement.printed_end else None,
         statement.rows_in_file, statement.rows_added,
         statement.balance_checked, statement.balance_consistent),
    )


# Paise-level rounding noise in parsed amounts and balances.
_BALANCE_TOLERANCE = 0.01


def balance_chain_check(
    rows: Iterable[tuple[float | None, float, str | None]], tolerance: float = _BALANCE_TOLERANCE
) -> tuple[int, int]:
    """Running-balance reconciliation of one statement's payments, in the order
    the statement lists them: (running_balance, amount, debit_credit) each.

    For each consecutive pair of balance-carrying payments, checks that the
    balance delta matches the signed amount of the later one - the rigor the
    parser used to pick the layout, so the UI can show "N/N rows balanced" and
    flag any break. A payment with no balance is skipped, not a break in the
    chain. Returns (checked, consistent). A statement with no chain has
    checked == 0: nothing to contradict.

    Migration 043 backfilled stored statements with the same rule in SQL, and the
    balanced result of every stored statement depends on it, so a payment with no
    balance is skipped here. pipeline/ingest.py's `_chain_consistency`, which only
    picks the direction of a same-day statement, restarts at such a payment
    instead; that is deliberate and the two are not merged.
    """
    checked = consistent = 0
    prev: float | None = None
    for balance, amount, direction in rows:
        if balance is None:
            continue
        if prev is not None and direction is not None:
            checked += 1
            expected = amount if direction == "credit" else -amount
            if abs((balance - prev) - expected) <= tolerance:
                consistent += 1
        prev = balance
    return checked, consistent


def statement_balance_checks(
    conn: sqlite3.Connection, statement_id: str | None = None
) -> dict[str, dict]:
    """Per-statement running-balance reconciliation, keyed by statement id.

    Returns {statement_id: {"checked": int, "consistent": int, "balanced": bool}}.
    A statement with no balance chain (checked == 0) is reported balanced=True
    (nothing to contradict), so the UI shows a check only when checked > 0.
    With statement_id, only that statement is computed.

    The check is stored with the statement when it is added, over the whole file
    as parsed (a file that overlapped an earlier one stores only the payments
    that were new, which are not a chain). A statement written without it (the
    sample data) is checked from its stored payments.
    """
    out: dict[str, dict] = {}
    unchecked: list[str] = []
    for r in conn.execute(
        "SELECT id, balance_checked, balance_consistent FROM statements WHERE (? IS NULL OR id = ?)",
        (statement_id, statement_id),
    ):
        if r["balance_checked"] is None or r["balance_consistent"] is None:
            unchecked.append(r["id"])
        else:
            out[r["id"]] = _check_result(r["balance_checked"], r["balance_consistent"])
    for stmt_id in unchecked:
        rows = conn.execute(
            "SELECT running_balance, amount, debit_credit FROM transactions "
            "WHERE statement_id = ? ORDER BY rowid",
            (stmt_id,),
        )
        out[stmt_id] = _check_result(*balance_chain_check((r[0], r[1], r[2]) for r in rows))
    return out


def _check_result(checked: int, consistent: int) -> dict:
    return {"checked": checked, "consistent": consistent, "balanced": consistent == checked}


def delete_payments(conn: sqlite3.Connection, txn_ids: list[str]) -> None:
    """Remove payments with everything that hangs off them: their labels, their
    embeddings and their links. A payment paired with one of them goes back to To
    sort (it must not stay Self Transfers with nobody on the other end) and the
    user's recorded unpairings of these payments go too. Call it inside the
    caller's write transaction; pairing may now be unambiguous elsewhere, so the
    caller runs it again afterwards."""
    if not txn_ids:
        return
    ids = json.dumps(txn_ids)  # one variable however many there are
    listed = "(SELECT value FROM json_each(?))"
    release_transfers(conn, txn_ids, drop_decisions=True)
    conn.execute(f"DELETE FROM annotations WHERE transaction_id IN {listed}", (ids,))
    delete_embeddings(conn, txn_ids)
    # transaction_links references transactions(id) without ON DELETE CASCADE, so
    # links must go before the transactions or the FK check aborts the delete. A
    # link can cross a statement boundary, so match on either endpoint.
    conn.execute(
        f"DELETE FROM transaction_links WHERE txn_a IN {listed} OR txn_b IN {listed}",
        (ids, ids),
    )
    conn.execute(f"DELETE FROM transactions WHERE id IN {listed}", (ids,))


def merge_duplicate_payments(
    conn: sqlite3.Connection, duplicates: Sequence[tuple[str, str]]
) -> tuple[int, int]:
    """Carry what the user did to each duplicate payment onto the payment the
    account already had (its survivor), so deleting the duplicate loses none of it.
    Returns (carried, not_carried): how many duplicates had work that now sits on
    a survivor, and how many had a label, note, name or group role of the user's
    that differed from the survivor's own and was dropped in its favour, or a transfer
    pair that could not move (one duplicate can be both).

    The survivor's own work wins; the duplicate's fills what it lacks:
    - a note and a name, where the survivor has none;
    - a label the user made (manual, imported, user rule), in place of a machine
      label or none, kept exactly as it was (source and original source too);
    - group memberships, unless the survivor is in the group already;
    - a Teach Me skip, where the survivor was not skipped;
    - links to other payments, unless that would join a payment to itself or the
      survivor already has a link to that payment, of any type (two links to one
      payment would take it off a category twice);
    - a transfer pair (one link and a `pair` label on each side): see
      `move_pair_to_survivor`; a payment keeps at most one transfer link;
    - the user's recorded unpairings, re-pointed at the survivor.
    Call it inside the caller's write transaction, before the duplicates are deleted."""
    carried = 0
    not_carried = 0
    for dup, survivor in duplicates:
        moved = 0
        dropped = 0
        survivor_label = conn.execute("SELECT source FROM annotations WHERE transaction_id = ?", (survivor,)).fetchone()
        survivor_label_is_users = survivor_label is not None and survivor_label["source"] in USER_LABEL_SOURCES

        for column in ("user_note", "display_name"):
            theirs_text = conn.execute(f"SELECT {column} FROM transactions WHERE id = ?", (dup,)).fetchone()[0]
            own_text = conn.execute(f"SELECT {column} FROM transactions WHERE id = ?", (survivor,)).fetchone()[0]
            if theirs_text and not own_text:
                conn.execute(f"UPDATE transactions SET {column} = ? WHERE id = ?", (theirs_text, survivor))
                moved += 1
            elif theirs_text and own_text and theirs_text != own_text:
                dropped += 1

        label_columns = "merchant, category, subcategory, tags, source"
        theirs = conn.execute(f"SELECT {label_columns} FROM annotations WHERE transaction_id = ?", (dup,)).fetchone()
        if theirs is not None and theirs["source"] in USER_LABEL_SOURCES:
            own = conn.execute(f"SELECT {label_columns} FROM annotations WHERE transaction_id = ?", (survivor,)).fetchone()
            if own is None or own["source"] not in USER_LABEL_SOURCES:
                conn.execute("DELETE FROM annotations WHERE transaction_id = ?", (survivor,))
                # The row itself moves, so the label is exactly as the user left it.
                conn.execute("UPDATE annotations SET transaction_id = ? WHERE transaction_id = ?", (survivor, dup))
                moved += 1
            elif tuple(own)[:4] != tuple(theirs)[:4]:
                dropped += 1

        # A pair moves with its `pair` label or not at all (after the user's own label
        # is carried, so a hand-made Self Transfers label on the duplicate goes with
        # its link). Pairing runs again after the move, so a released pair can return.
        if move_pair_to_survivor(conn, dup, survivor, survivor_label_is_users=survivor_label_is_users):
            dropped += 1
        # What the user took apart stays apart on the survivor.
        moved += repoint_unpairings(conn, dup, survivor)

        # Set aside in Teach Me stays set aside; the survivor's own time wins.
        moved += conn.execute(
            "UPDATE transactions SET review_snoozed_at = "
            "(SELECT review_snoozed_at FROM transactions WHERE id = ?) "
            "WHERE id = ? AND review_snoozed_at IS NULL "
            "AND (SELECT review_snoozed_at FROM transactions WHERE id = ?) IS NOT NULL",
            (dup, survivor, dup),
        ).rowcount

        for member in conn.execute(
            "SELECT group_id, role, people, labels, txn_type FROM transaction_group_members WHERE transaction_id = ?",
            (dup,),
        ).fetchall():
            own_member = conn.execute(
                "SELECT role, people, labels, txn_type FROM transaction_group_members "
                "WHERE group_id = ? AND transaction_id = ?",
                (member["group_id"], survivor),
            ).fetchone()
            if own_member is None:
                conn.execute(
                    "UPDATE transaction_group_members SET transaction_id = ? WHERE group_id = ? AND transaction_id = ?",
                    (survivor, member["group_id"], dup),
                )
                moved += 1
            elif tuple(own_member) != tuple(member)[1:]:
                dropped += 1
        # What could not move (the survivor is in that group already) is not doubled.
        conn.execute("DELETE FROM transaction_group_members WHERE transaction_id = ?", (dup,))

        for link in conn.execute(
            "SELECT id, txn_a, txn_b FROM transaction_links WHERE txn_a = ? OR txn_b = ?", (dup, dup)
        ).fetchall():
            other = link["txn_b"] if link["txn_a"] == dup else link["txn_a"]
            low, high = sorted((survivor, other))
            if other == survivor or conn.execute(
                "SELECT 1 FROM transaction_links WHERE txn_a = ? AND txn_b = ? AND id != ?",
                (low, high, link["id"]),
            ).fetchone():
                conn.execute("DELETE FROM transaction_links WHERE id = ?", (link["id"],))
            else:
                conn.execute("UPDATE transaction_links SET txn_a = ?, txn_b = ? WHERE id = ?", (low, high, link["id"]))
                moved += 1

        carried += 1 if moved else 0
        not_carried += 1 if dropped else 0
    return carried, not_carried


def payment_months(conn: sqlite3.Connection) -> list[str]:
    """Every month ('YYYY-MM') that has at least one payment, oldest first. A
    statement can span several months, so months come from payments, not statements."""
    return [
        r[0] for r in conn.execute(
            "SELECT DISTINCT strftime('%Y-%m', txn_date) FROM transactions ORDER BY 1"
        )
    ]


def month_transaction_counts(conn: sqlite3.Connection) -> dict[str, int]:
    """How many transactions each month holds, oldest first."""
    return dict(
        conn.execute("SELECT strftime('%Y-%m', txn_date), COUNT(*) FROM transactions GROUP BY 1 ORDER BY 1")
    )


def insert_transaction(conn: sqlite3.Connection, txn: Transaction) -> None:
    """Insert a transaction row. txn.statement_id must be set before calling."""
    if txn.statement_id is None:
        raise ValueError("transaction.statement_id must be set before inserting")
    from finance_copilot.pipeline.counterparty import normalize_identity, resolve_counterparty_key

    conn.execute(
        """
        INSERT INTO transactions
            (id, statement_id, txn_date, amount, debit_credit, raw_description, running_balance, upi_meta, counterparty_key)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (
            txn.id,
            txn.statement_id,
            txn.txn_date.isoformat(),
            txn.amount,
            txn.debit_credit,
            txn.raw_description,
            txn.running_balance,
            txn.upi_meta,
            resolve_counterparty_key(conn, normalize_identity(txn.raw_description)),
        ),
    )


# The UPI note as stored (NULL when there is none, or the stored text is not JSON).
_UPI_NOTE = "CASE WHEN json_valid(t.upi_meta) THEN json_extract(t.upi_meta, '$.note') END"


def _parse_amount_query(q: str) -> float | None:
    """Parse a search query as a rupee amount, tolerating ₹, commas, and spaces.

    Returns the float when the whole query is numeric (so 'swiggy' isn't treated
    as an amount), else None. Powers amount search from the global palette.
    """
    cleaned = q.strip().lstrip("₹").replace(",", "").replace(" ", "")
    if not cleaned:
        return None
    try:
        return float(cleaned)
    except ValueError:
        return None


def _guess_sql(conn: sqlite3.Connection) -> tuple[str, tuple]:
    """annotations.guess_condition at the current review bar."""
    # Imported here: annotations reaches this module through months.
    from finance_copilot.db.queries.annotations import guess_condition
    from finance_copilot.db.queries.app_settings import get_confidence_threshold

    return guess_condition(get_confidence_threshold(conn))


# What a payment's state can be, in the words a filter uses. Every payment is in exactly
# one: `unsorted` has no category, or only one held back (common.unsorted_sql), `guessed`
# has a guess below the review bar, `sorted` is the rest. The last two are what To sort
# and the statements' sorted counts go by (annotations._queue_condition).
PAYMENT_STATES = ("sorted", "unsorted", "guessed")

_DEBIT_CREDIT = {"out": "debit", "in": "credit"}

# A payment's tags as rows. Values from before migration 014 are comma-separated text.
_TAGS = (
    "json_each(CASE WHEN json_valid(a.tags) THEN a.tags "
    "ELSE '[' || replace(json_quote(COALESCE(a.tags, '')), ',', '\",\"') || ']' END)"
)


def _state_condition(conn: sqlite3.Connection, state: str) -> tuple[str, tuple]:
    # annotations.py reads the months, which read this module.
    from finance_copilot.db.queries.annotations import _queue_condition
    from finance_copilot.db.queries.app_settings import get_confidence_threshold

    if state == "unsorted":
        return unsorted_sql("a"), ()
    if state == "guessed":
        return _guess_sql(conn)
    if state == "sorted":
        # A closed month is out of the queue, so what has no category is left out by name.
        queued, params = _queue_condition(get_confidence_threshold(conn))
        return f"(NOT {queued} AND NOT {unsorted_sql('a')})", params
    raise ValueError(f"unknown state {state!r}")


def _payee_condition(conn: sqlite3.Connection, text: str) -> tuple[str, list]:
    """Payments whose payee reads like `text`: the name a row shows (payee.py), and what
    is behind it (the payee as the bank wrote it, the merchant sorting set). A payment to
    a payee is found by the payee's name even when the payment has a name of its own."""
    wanted = fold(text)
    keys = [key for key, label in payee_labels(conn).items() if wanted in fold(label)]
    return (
        "(instr(fold(t.display_name), ?) > 0 OR instr(fold(a.merchant), ?) > 0 "
        "OR instr(fold(t.counterparty_key), ?) > 0 "
        "OR t.counterparty_key IN (SELECT value FROM json_each(?)) "
        # With nothing else to go by, the row shows the printed line.
        "OR (t.counterparty_key IS NULL AND TRIM(COALESCE(a.merchant, '')) = '' "
        "AND instr(fold(t.raw_description), ?) > 0))",
        [wanted, wanted, wanted, json.dumps(keys), wanted],
    )


def _filter_conditions(
    conn: sqlite3.Connection,
    *,
    statement_id: str | None = None,
    month: str | None = None,
    start: str | None = None,
    end: str | None = None,
    unannotated: bool = False,
    q: str | None = None,
    categories: list[str] | None = None,
    subcategories: list[str] | None = None,
    sources: list[str] | None = None,
    merchant: str | None = None,
    payee: str | None = None,
    payee_keys: list[str] | None = None,
    person_token: str | None = None,
    text: str | None = None,
    tags: list[str] | None = None,
    direction: str | None = None,
    state: str | None = None,
    min_amount: float | None = None,
    max_amount: float | None = None,
    account_id: str | None = None,
    account_ids: list[str] | None = None,
    guess: bool = False,
) -> tuple[list[str], list]:
    """The one WHERE clause for payments, over transactions `t` LEFT JOINed to annotations
    `a`: the list, its summary, the grouped totals and the actions all build it here, so a
    total can never count different rows from the list it describes. Every filter given
    has to hold; one that takes several values holds when any of them does.

    q               the Ledger's search box: a case-insensitive substring of the printed line,
                    the merchant, the UPI note, or a name or note the user wrote; a number also
                    matches the amount
    payee           a substring of the payee's name (_payee_condition)
    text            a substring of the note (the user's or the UPI note) or the printed line
    payee_keys      the grouping keys insights rows carry (payee.payee_groups)
    guess           only the best guesses waiting to be checked (annotations.guess_condition)
    person_token    a person's match text (db/queries/people.py)
    start, end      first and last day, both included, as ISO dates
    direction       "in" (credits) or "out" (debits)
    state           one of PAYMENT_STATES
    categories      effective categories; Uncategorized also matches rows with no annotation
    subcategories   effective subcategories; Other also matches payments with none, as the
                    category breakdown files them
    sources, merchant, tags  annotation fields, so they only match annotated rows
    """
    params: list = []
    conditions: list[str] = []

    if unannotated:
        conditions.append("a.id IS NULL")

    if guess:
        is_guess, guess_params = _guess_sql(conn)
        conditions.append(is_guess)
        params += guess_params

    if q:
        # fold (db/connection.py) on both sides, so case is ignored in every script.
        clauses = [
            *(f"instr(fold({column}), ?) > 0" for column in (
                "t.raw_description", "a.merchant", _UPI_NOTE,
                # What the user wrote: the name of this payment, and its note.
                "t.display_name", "t.user_note",
            )),
            "t.counterparty_key IN (SELECT counterparty_key FROM payee_names WHERE instr(fold(name), ?) > 0)",
        ]
        params += [fold(q)] * 6
        # A numeric query also matches on amount (exact or, for a whole-rupee
        # query, the rupee part), so "1200" finds the ₹1,200 transaction.
        amount = _parse_amount_query(q)
        if amount is not None:
            if "." in q:
                clauses.append("t.amount = ?")
                params.append(amount)
            else:
                clauses.append("CAST(t.amount AS INTEGER) = ?")
                params.append(int(amount))
        conditions.append("(" + " OR ".join(clauses) + ")")

    if categories:
        # Uncategorized is "not sorted" (common.unsorted_sql), which includes
        # rows with no annotation at all, so it matches what Insights counts. A named
        # category matches on the effective category too, so a payment waiting on a
        # pair is in Uncategorized and in no other, the way Insights files it.
        named = [c for c in categories if c != UNCATEGORIZED]
        clauses = []
        if named:
            clauses.append(f"{effective_category_sql('a')} IN ({','.join('?' * len(named))})")
            params += named
        if len(named) != len(categories):
            clauses.append(unsorted_sql("a"))
        conditions.append("(" + " OR ".join(clauses) + ")")

    if subcategories:
        conditions.append(
            f"COALESCE(NULLIF({effective_subcategory_sql('a')}, ''), 'Other') "
            f"IN ({','.join('?' * len(subcategories))})"
        )
        params += subcategories

    if tags:
        conditions.append(
            f"EXISTS (SELECT 1 FROM {_TAGS} tag WHERE fold(tag.value) IN ({','.join('?' * len(tags))}))"
        )
        params += [fold(tag) for tag in tags]

    if state:
        condition, state_params = _state_condition(conn, state)
        conditions.append(condition)
        params += state_params

    if payee:
        condition, payee_params = _payee_condition(conn, payee)
        conditions.append(condition)
        params += payee_params

    if text:
        conditions.append(
            "(" + " OR ".join(
                f"instr(fold({column}), ?) > 0" for column in ("t.user_note", _UPI_NOTE, "t.raw_description")
            ) + ")"
        )
        params += [fold(text)] * 3

    if sources:
        placeholders = ",".join("?" * len(sources))
        conditions.append(f"a.source IN ({placeholders})")
        params += sources

    if merchant:
        conditions.append("a.merchant = ?")
        params.append(merchant)

    if payee_keys:
        # The key a Money Map row was grouped on (payee.payee_groups), so a drill lists
        # exactly the payments the row adds up, whatever anyone has since called them.
        conditions.append("t.id IN (SELECT value FROM json_each(?))")
        params.append(json.dumps(payee_groups(conn).ids(payee_keys)))

    if person_token:
        # Person→transaction matching is token-based (VPA-exact or name-prefix on
        # counterparty_key), not a stored FK, so resolve to ids the same way the
        # People page and the pipeline do, then filter on them. An empty match
        # forces an empty result rather than matching everything.
        from finance_copilot.db.queries.people import matched_transaction_ids

        ids = matched_transaction_ids(conn, person_token)
        if ids:
            conditions.append("t.id IN (SELECT value FROM json_each(?))")
            params.append(json.dumps(list(ids)))
        else:
            conditions.append("1 = 0")

    if statement_id:
        conditions.append("t.statement_id = ?")
        params.append(statement_id)

    account_condition, account_params = account_condition_sql(account_id)
    if account_condition:
        conditions.append(account_condition)
        params += account_params
    if account_ids:
        each = [account_condition_sql(one) for one in account_ids]
        conditions.append("(" + " OR ".join(condition for condition, _ in each) + ")")
        params += [value for _, values in each for value in values]

    if month:
        conditions.append("strftime('%Y-%m', t.txn_date) = ?")
        params.append(month)
    if start:
        conditions.append("date(t.txn_date) >= ?")
        params.append(start)
    if end:
        conditions.append("date(t.txn_date) <= ?")
        params.append(end)

    if direction:
        conditions.append("t.debit_credit = ?")
        params.append(_DEBIT_CREDIT[direction])

    if min_amount is not None:
        conditions.append("t.amount >= ?")
        params.append(min_amount)
    if max_amount is not None:
        conditions.append("t.amount <= ?")
        params.append(max_amount)

    return conditions, params


def list_transactions(
    conn: sqlite3.Connection,
    *,
    include_annotation: bool = False,
    sort: str = "date",
    order: str = "desc",
    after: str | None = None,
    limit: int | None = None,
    **filters,
) -> list[TxnRow]:
    """Return payments as a list of dicts, with the filters of _filter_conditions.

    include_annotation adds each row's annotation (same shape as the per-id
    endpoint: annotation_id, category, ...) so list pages need one round-trip. Each
    such row also says `waiting_on_pair`: its category is a guess held back because
    the payment could be a move between the user's accounts (common.waiting_on_pair_sql),
    so the money figures file it under Uncategorized while `category` keeps the guess,
    and `guess`: it is a best guess waiting to be checked (annotations.guess_condition).
    after/limit give keyset pagination: pass the last row's id to get the next
    page in (txn_date, id) order.
    """
    columns = "t.*"
    select_params: tuple = ()
    if include_annotation:
        is_guess, select_params = _guess_sql(conn)
        columns += f""", a.id AS annotation_id, a.merchant, a.category, a.subcategory,
                   a.tags, a.confidence, a.source, a.original_source, a.annotated_at,
                   {waiting_on_pair_sql('a')} AS waiting_on_pair,
                   {is_guess} AS guess"""
    query = f"SELECT {columns} FROM transactions t LEFT JOIN annotations a ON a.transaction_id = t.id"
    conditions, params = _filter_conditions(conn, **filters)

    # Sort key + direction, always tie-broken by id for a stable keyset order.
    sort_col = "t.amount" if sort == "amount" else "t.txn_date"
    direction = "ASC" if order == "asc" else "DESC"
    cmp = ">" if direction == "ASC" else "<"

    if after:
        cursor = conn.execute(
            "SELECT txn_date, amount, id FROM transactions WHERE id = ?", (after,)
        ).fetchone()
        if cursor is not None:
            cursor_val = cursor["amount"] if sort == "amount" else cursor["txn_date"]
            # Keyset on (sort_col, id) so pagination follows the chosen order.
            conditions.append(f"({sort_col}, t.id) {cmp} (?, ?)")
            params += [cursor_val, cursor["id"]]

    if conditions:
        query += " WHERE " + " AND ".join(conditions)

    query += f" ORDER BY {sort_col} {direction}, t.id {direction}"

    if limit is not None:
        query += " LIMIT ?"
        params.append(limit)

    rows = [dict(row) for row in conn.execute(query, [*select_params, *params]).fetchall()]
    if include_annotation:
        for row in rows:
            row["waiting_on_pair"] = bool(row["waiting_on_pair"])
            row["guess"] = bool(row["guess"])
    return rows


def get_transaction_row(conn: sqlite3.Connection, transaction_id: str) -> dict | None:
    """One payment in list_transactions' shape with its annotation, plus the reasoning trace."""
    row = conn.execute(
        f"""
        SELECT t.*, a.id AS annotation_id, a.merchant, a.category, a.subcategory,
               a.tags, a.confidence, a.source, a.annotated_at, a.reasoning,
               {waiting_on_pair_sql('a')} AS waiting_on_pair
        FROM transactions t
        LEFT JOIN annotations a ON a.transaction_id = t.id
        WHERE t.id = ?
        """,
        (transaction_id,),
    ).fetchone()
    return {**dict(row), "waiting_on_pair": bool(row["waiting_on_pair"])} if row else None


def summarize_transactions(conn: sqlite3.Connection, **filters) -> dict:
    """Count and debit/credit totals of exactly the rows list_transactions
    would return for the same filters (all pages, not just the first)."""
    conditions, params = _filter_conditions(conn, **filters)
    where = (" WHERE " + " AND ".join(conditions)) if conditions else ""
    row = conn.execute(
        f"""
        SELECT COUNT(*) AS n,
               COALESCE(SUM(CASE WHEN t.debit_credit = 'debit' THEN t.amount END), 0) AS money_out,
               COALESCE(SUM(CASE WHEN t.debit_credit = 'credit' THEN t.amount END), 0) AS money_in
        FROM transactions t
        LEFT JOIN annotations a ON a.transaction_id = t.id{where}
        """,
        params,
    ).fetchone()
    return {
        "count": row["n"],
        "money_out": round(row["money_out"], 2),
        "money_in": round(row["money_in"], 2),
    }


def payee_keys_matching(conn: sqlite3.Connection, payee: str) -> list[str] | None:
    """The payee keys (`payee_keys`) that select exactly the payments the `payee` filter
    does, or None when no set of keys does: a payment found by a name of its own, whose
    payee has others, or one with no key at all."""
    conditions, params = _filter_conditions(conn, payee=payee)
    groups = payee_groups(conn).keys
    keys = {
        groups.get(r[0]) for r in conn.execute(
            "SELECT t.id FROM transactions t "
            f"LEFT JOIN annotations a ON a.transaction_id = t.id WHERE {' AND '.join(conditions)}",
            params,
        )
    }
    if None in keys or not keys:
        return None
    found = sorted(keys)
    # Every payment found has one of these keys, so equal counts are equal sets.
    same = summarize_transactions(conn, payee_keys=found) == summarize_transactions(conn, payee=payee)
    return found if same else None


def payment_states(conn: sqlite3.Connection, transaction_ids: list[str]) -> dict[str, str]:
    """{payment id: its state}, one of PAYMENT_STATES each."""
    states: dict[str, str] = {}
    for state in PAYMENT_STATES:
        condition, params = _state_condition(conn, state)
        for row in conn.execute(
            "SELECT t.id FROM transactions t LEFT JOIN annotations a ON a.transaction_id = t.id "
            f"WHERE t.id IN (SELECT value FROM json_each(?)) AND {condition}",
            (json.dumps(transaction_ids), *params),
        ):
            states[row[0]] = state
    return states


def list_transaction_facets(
    conn: sqlite3.Connection,
    statement_id: str | None = None,
    month: str | None = None,
    account_id: str | None = None,
) -> dict[str, list[str]]:
    """Distinct annotation categories and sources within the statement/month/account
    scope, for populating filter options. Deliberately ignores the annotation
    filters themselves so an active filter never hides its sibling options.
    Categories are the effective ones (common.effective_category_sql), the same the
    category filter matches on, so every option returns rows: a guess held back as
    waiting on a pair is not offered under its own name."""
    conditions: list[str] = []
    params: list = []
    if statement_id:
        conditions.append("t.statement_id = ?")
        params.append(statement_id)
    account_condition, account_params = account_condition_sql(account_id)
    if account_condition:
        conditions.append(account_condition)
        params += account_params
    if month:
        conditions.append("strftime('%Y-%m', t.txn_date) = ?")
        params.append(month)
    where = (" AND " + " AND ".join(conditions)) if conditions else ""

    def distinct(column: str) -> list[str]:
        expression = effective_category_sql("a") if column == "category" else f"a.{column}"
        rows = conn.execute(
            f"""
            SELECT DISTINCT {expression} AS v
            FROM annotations a
            JOIN transactions t ON t.id = a.transaction_id
            WHERE a.{column} IS NOT NULL{where}
            ORDER BY v
            """,
            params,
        ).fetchall()
        return [row["v"] for row in rows]

    categories = distinct("category")
    # Rows with no annotation are filterable as Uncategorized, so offer it
    # whenever any row in scope is unsorted.
    has_unsorted = conn.execute(
        f"""
        SELECT 1 FROM transactions t
        LEFT JOIN annotations a ON a.transaction_id = t.id
        WHERE {unsorted_sql("a")}{where}
        LIMIT 1
        """,
        params,
    ).fetchone()
    if has_unsorted and UNCATEGORIZED not in categories:
        categories = sorted([*categories, UNCATEGORIZED])
    return {"categories": categories, "sources": distinct("source")}
