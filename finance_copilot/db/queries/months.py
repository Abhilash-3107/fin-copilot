"""A month as a unit of work: open, ready or closed.

Only `closed` is stored (month_closes, with the summary written at close). `ready` is
computed from the ledger: every step of the checklist is done. A closed month's checklist
and figures are the snapshot taken when it was closed, so they read the same later.

What closing protects is enforced by triggers in migration 046, not here; this module
decides when a close is allowed, writes and removes the snapshot, and gives the writers
that run in the background the one SQL fragment that keeps them out of closed months
(OUTSIDE_CLOSED_MONTHS_SQL).

Checklist (open months). Each step says `done` and `required`; only required steps decide
whether a month is ready and whether it can be closed.
  statements     at least one statement touches the month, and none of the statements
                 overlapping it fails its balance check. `accounts` lists the accounts with
                 a statement touching the month and how far each reaches; no account type
                 is assumed, so one that stops early or has nothing in the month blocks
                 nothing.
  uncategorised  no payment of the month is without a category, and no open transfer
                 question of another month has its other side here: a payment waiting
                 on a pair (common.waiting_on_pair_sql) counts in the months of both
                 payments, once each, because closing either would settle it and move
                 the other month's figures. `elsewhere`, present only then, is how
                 many of `count` those are, and `other_months` names the months
                 they are answered in.
  to_confirm     not required. No payment of the month is a best guess waiting to be
                 checked (annotations.guess_condition; skipped ones included). The queue's
                 other items have no category: they are `uncategorised`. Guesses still
                 open at the close stay as they are and leave the queue until a reopen.
  month_over     the month's last day is before today.
"""
from __future__ import annotations

import calendar
import json
import sqlite3
from datetime import date

from finance_copilot import clock
from finance_copilot.db.connection import write_transaction
from finance_copilot.db.queries.accounts import account_labels
from finance_copilot.db.queries.app_settings import get_confidence_threshold
from finance_copilot.db.queries.common import unsorted_sql, waiting_on_pair_sql
from finance_copilot.db.queries.coverage import month_coverage, statement_spans, touching
from finance_copilot.db.queries.transactions import payment_months, statement_balance_checks
from finance_copilot.db.queries.transfers import fits_sql

SNAPSHOT_VERSION = 1
# Years a statement can be from. `[0-9]`, not `\d`: the pattern is shown to models, some of
# whose runtimes cannot read `\d`, and `\d` takes digits of other scripts.
MONTH_PATTERN = r"^(19|20)[0-9]{2}-(0[1-9]|1[0-2])$"

# Appended to the WHERE of any query that picks payments for a bulk or background write
# (alias `t` is the transaction): such a job leaves closed months alone instead of
# running into the trigger.
OUTSIDE_CLOSED_MONTHS_SQL = "substr(t.txn_date, 1, 7) NOT IN (SELECT month FROM month_closes)"

CLOSED_PAYMENT_MESSAGE = "That transaction is in a closed month. Reopen the month to change it."


class MonthConflict(Exception):
    """A request the month's state refuses. The API answers 409 with `detail` and `code`
    (plus anything in `extra`); nothing has been written."""

    def __init__(self, code: str, detail: str, **extra):
        super().__init__(detail)
        self.code = code
        self.detail = detail
        self.extra = extra


def month_label(month: str) -> str:
    """'2026-10' as 'October 2026'."""
    return f"{calendar.month_name[int(month[5:7])]} {month[:4]}"


def month_bounds(month: str) -> tuple[str, str]:
    """The first and last day of '2026-10', as ISO dates."""
    year, mon = int(month[:4]), int(month[5:7])
    return f"{month}-01", f"{month}-{calendar.monthrange(year, mon)[1]:02d}"


def closed_months(conn: sqlite3.Connection) -> set[str]:
    return {r[0] for r in conn.execute("SELECT month FROM month_closes")}


def closed_months_among(conn: sqlite3.Connection, months) -> list[str]:
    """The closed months among `months`, oldest first."""
    closed = closed_months(conn)
    return sorted({m for m in months if m in closed})


def refuse_closed(conn: sqlite3.Connection, months, *, action: str) -> None:
    """Raise MonthConflict naming the oldest closed month among `months`. `action` is the
    end of the sentence "Reopen it to ...", for example "add this statement"."""
    found = closed_months_among(conn, months)
    if found:
        raise MonthConflict(
            "month_closed",
            f"{month_label(found[0])} is closed. Reopen it to {action}.",
            month=found[0],
        )


def _months_of(conn: sqlite3.Connection, txn_ids: list[str], *, with_partners: bool) -> set[str]:
    """The months of these payments, and (with_partners) of every payment linked to one
    of them: deleting a payment deletes its links, which net the partner's month too."""
    months: set[str] = set()
    for start in range(0, len(txn_ids), 400):
        chunk = txn_ids[start:start + 400]
        marks = ",".join("?" * len(chunk))
        months.update(
            r[0] for r in conn.execute(
                f"SELECT DISTINCT substr(txn_date, 1, 7) FROM transactions WHERE id IN ({marks})", chunk
            )
        )
        if with_partners:
            months.update(
                r[0] for r in conn.execute(
                    f"SELECT DISTINCT substr(o.txn_date, 1, 7) FROM transaction_links l "
                    f"JOIN transactions o ON o.id IN (l.txn_a, l.txn_b) "
                    f"WHERE l.txn_a IN ({marks}) OR l.txn_b IN ({marks})",
                    chunk + chunk,
                )
            )
    return months


def refuse_closed_payments(
    conn: sqlite3.Connection, txn_ids: list[str], *, action: str = "change it", with_partners: bool = False
) -> None:
    """Refuse an explicit edit when any of these payments is in a closed month (the whole
    request: a bulk edit never applies half). With `with_partners` the months of the
    payments linked to them count too (a delete takes the links with it)."""
    refuse_closed(conn, _months_of(conn, txn_ids, with_partners=with_partners), action=action)


def ids_touching_closed(conn: sqlite3.Connection, txn_ids: list[str]) -> set[str]:
    """Which of these payments are in a closed month or linked to a payment in one: the
    ones a background write must leave alone."""
    closed = closed_months(conn)
    if not closed:
        return set()
    found: set[str] = set()
    for start in range(0, len(txn_ids), 400):
        chunk = txn_ids[start:start + 400]
        marks = ",".join("?" * len(chunk))
        found.update(
            r[0] for r in conn.execute(
                f"SELECT t.id FROM transactions t WHERE t.id IN ({marks}) AND ("
                f"substr(t.txn_date, 1, 7) IN (SELECT month FROM month_closes) OR EXISTS ("
                f"SELECT 1 FROM transaction_links l JOIN transactions o ON o.id IN (l.txn_a, l.txn_b) "
                f"WHERE (l.txn_a = t.id OR l.txn_b = t.id) AND substr(o.txn_date, 1, 7) IN (SELECT month FROM month_closes)))",
                chunk,
            )
        )
    return found


def _events(conn: sqlite3.Connection, month: str | None = None) -> list[dict]:
    rows = conn.execute(
        "SELECT month, event, at FROM month_events WHERE (? IS NULL OR month = ?) ORDER BY id",
        (month, month),
    )
    return [dict(r) for r in rows]


class _Context:
    """What every month's checklist reads, loaded once."""

    def __init__(self, conn: sqlite3.Connection):
        self.conn = conn
        self.spans = statement_spans(conn)
        self.checks = statement_balance_checks(conn)
        self.labels = account_labels(conn)
        self.today = clock.today()
        threshold = get_confidence_threshold(conn)
        from finance_copilot.db.queries.annotations import guess_condition

        condition, params = guess_condition(threshold)
        self.uncategorised = {
            r["month"]: {"count": r["n"], "amount": round(r["total"], 2)}
            for r in conn.execute(
                f"SELECT substr(t.txn_date, 1, 7) AS month, COUNT(*) AS n, COALESCE(SUM(t.amount), 0) AS total "
                f"FROM transactions t LEFT JOIN annotations a ON a.transaction_id = t.id "
                f"WHERE {unsorted_sql('a')} GROUP BY 1"
            )
        }
        # {month: {asking payment: (its month, amount)}}: open transfer questions asked in
        # another month whose other side is in this one.
        self.asked_elsewhere: dict[str, dict[str, tuple[str, float]]] = {}
        for r in conn.execute(
            f"SELECT substr(o.txn_date, 1, 7) AS month, substr(t.txn_date, 1, 7) AS asked_in, t.id, t.amount "
            f"FROM transactions t JOIN annotations a ON a.transaction_id = t.id "
            f"JOIN transactions o ON o.debit_credit != t.debit_credit AND {fits_sql('t', 'o')} "
            f"WHERE {waiting_on_pair_sql('a')} AND substr(o.txn_date, 1, 7) != substr(t.txn_date, 1, 7)"
        ):
            self.asked_elsewhere.setdefault(r["month"], {})[r["id"]] = (r["asked_in"], r["amount"])
        self.queued = {
            r["month"]: r["n"]
            for r in conn.execute(
                f"SELECT substr(t.txn_date, 1, 7) AS month, COUNT(*) AS n "
                f"FROM transactions t LEFT JOIN annotations a ON a.transaction_id = t.id "
                f"WHERE {condition} GROUP BY 1",
                params,
            )
        }


def _account_entry(ctx: _Context, account_id: str | None, items: list[dict], month: str) -> dict:
    first, last = month_bounds(month)
    found = touching(items, first, last)
    coverage = month_coverage(items, first, last)
    start, through = coverage["from"], coverage["through"]
    # Every day of the month, except that the account's first month counts from the
    # first day it has: a card cycle that starts on the 10th, or a first statement that
    # begins mid-month, is not a hole before the account existed.
    covered = coverage["ranges"] == [(start, last)]
    full = covered and (start == first or not coverage["earlier"])
    state = "in" if full else "partial"
    verdicts = [ctx.checks[s["id"]] for s in found if s["id"] in ctx.checks and ctx.checks[s["id"]]["checked"] > 0]
    balanced = None if not verdicts else all(v["balanced"] for v in verdicts)
    row = ctx.conn.execute("SELECT bank_name, account_ref FROM accounts WHERE id = ?", (account_id,)).fetchone()
    name = ctx.labels.get(account_id) or (row["bank_name"] if row else "Account")
    return {"account_id": account_id, "name": name, "state": state, "from": start, "through": through,
            "balanced": balanced}


def _statements_step(ctx: _Context, month: str) -> dict:
    first, last = month_bounds(month)
    accounts = [
        _account_entry(ctx, account_id, items, month)
        for account_id, items in ctx.spans.items()
        if touching(items, first, last)
    ]
    accounts.sort(key=lambda a: a["name"].lower())
    done = bool(accounts) and all(a["balanced"] is not False for a in accounts)
    return {"done": done, "accounts": accounts, "required": True}


def _open_checklist(ctx: _Context, month: str) -> dict:
    uncategorised = ctx.uncategorised.get(month, {"count": 0, "amount": 0.0})
    if asked := ctx.asked_elsewhere.get(month):
        uncategorised = {
            "count": uncategorised["count"] + len(asked),
            "amount": round(uncategorised["amount"] + sum(amount for _, amount in asked.values()), 2),
            "other_months": sorted({other for other, _ in asked.values()}),
            "elsewhere": len(asked),
        }
    queued = ctx.queued.get(month, 0)
    last = date.fromisoformat(month_bounds(month)[1])
    days_left = max(0, (last - ctx.today).days + 1)
    return {
        "statements": _statements_step(ctx, month),
        "uncategorised": {"done": uncategorised["count"] == 0, **uncategorised, "required": True},
        "to_confirm": {"done": queued == 0, "count": queued, "required": False},
        "month_over": {"done": last < ctx.today, "days_left": days_left, "required": True},
    }


def open_steps(checklist: dict) -> list[str]:
    """The required steps still open: what keeps a month from being ready to close."""
    return [name for name, step in checklist.items() if step["required"] and not step["done"]]


def _state(ctx: _Context, month: str, closed: dict[str, sqlite3.Row]) -> dict:
    events = _events(ctx.conn, month)
    if month in closed:
        row = closed[month]
        summary = json.loads(row["summary"])
        return {
            "month": month, "state": "closed", "checklist": summary["checklist"],
            "closed_at": row["closed_at"], "summary": summary, "events": events,
        }
    checklist = _open_checklist(ctx, month)
    return {
        "month": month, "state": "ready" if not open_steps(checklist) else "open",
        "checklist": checklist, "closed_at": None, "events": events,
    }


def _closed_rows(conn: sqlite3.Connection) -> dict[str, sqlite3.Row]:
    return {r["month"]: r for r in conn.execute("SELECT month, closed_at, summary FROM month_closes")}


def month_state(conn: sqlite3.Connection, month: str) -> dict:
    """{month, state: open|ready|closed, checklist, closed_at, summary (closed only), events}."""
    return _state(_Context(conn), month, _closed_rows(conn))


def month_states(conn: sqlite3.Connection) -> list[dict]:
    """Every month with payments, every closed month and the current month, oldest first."""
    ctx = _Context(conn)
    closed = _closed_rows(conn)
    months = set(payment_months(conn)) | set(closed) | {ctx.today.isoformat()[:7]}
    return [_state(ctx, m, closed) for m in sorted(months)]


def month_states_by_month(conn: sqlite3.Connection) -> dict[str, str]:
    """{month: state} for the books grid."""
    return {s["month"]: s["state"] for s in month_states(conn)}


def _learned(conn: sqlite3.Connection, month: str) -> dict:
    """The payees the user sorted in this month that now sort themselves: an established
    learned rule or an enabled rule of the user's covers them. {count, names} with up to
    six names, the payees with the most payments in the month first."""
    from finance_copilot.db.queries.learned_rules import lookup_learned_rule
    from finance_copilot.db.queries.payee import payee_labels
    from finance_copilot.db.queries.user_rules import list_user_rules, match_user_rule

    rows = conn.execute(
        "SELECT t.id, t.counterparty_key, t.debit_credit, t.raw_description, t.upi_meta "
        "FROM transactions t JOIN annotations a ON a.transaction_id = t.id "
        "WHERE substr(t.txn_date, 1, 7) = ? AND a.source = 'manual' AND t.counterparty_key IS NOT NULL "
        "ORDER BY t.txn_date, t.id",
        (month,),
    ).fetchall()
    rules = list_user_rules(conn, enabled_only=True)
    sorts_itself: dict[str, int] = {}
    seen: dict[str, bool] = {}
    for r in rows:
        key = r["counterparty_key"]
        if key not in seen:
            seen[key] = (
                lookup_learned_rule(conn, key, r["debit_credit"], before_txn_date=None) is not None
                or match_user_rule(rules, dict(r)) is not None
            )
        if seen[key]:
            sorts_itself[key] = sorts_itself.get(key, 0) + 1
    labels = payee_labels(conn, list(sorts_itself))
    ranked = sorted(sorts_itself, key=lambda k: (-sorts_itself[k], labels.get(k, k).lower()))
    return {"count": len(ranked), "names": [labels.get(k, k) for k in ranked[:6]]}


# The parts of the month's insights the snapshot keeps: what the summary page reads.
_FIGURE_KEYS = (
    "period", "comparison", "verdict", "categories", "breakdown",
    "recurring", "recurring_summary",
)


def figures(conn: sqlite3.Connection, month: str) -> dict | None:
    """The month's figures across all accounts, exactly as insights reports them now
    (None when the ledger has no payment in the month)."""
    from finance_copilot.db.queries.insights import summarize_insights

    if month not in payment_months(conn):
        return None
    insights = summarize_insights(conn, month)
    # A closed month has nothing waiting to be checked, and the snapshot reads that way.
    for row in (*insights["categories"], *insights["breakdown"]["extras"]):
        row["guess"] = 0.0
    return {key: insights[key] for key in _FIGURE_KEYS}


def close_month(conn: sqlite3.Connection, month: str) -> dict:
    """Close a month that is ready: write its snapshot and log the event in one
    transaction. Raises MonthConflict `already_closed` or `not_ready`."""
    from finance_copilot.db.queries.changes import month_changes

    with write_transaction(conn):
        if month in closed_months(conn):
            raise MonthConflict("already_closed", f"{month_label(month)} is already closed.")
        ctx = _Context(conn)
        checklist = _open_checklist(ctx, month)
        steps = open_steps(checklist)
        if steps:
            raise MonthConflict(
                "not_ready", f"{month_label(month)} is not ready to close yet.",
                open_steps=steps, checklist=checklist,
            )
        summary = {
            "version": SNAPSHOT_VERSION,
            "month": month,
            "figures": figures(conn, month),
            "checklist": checklist,
            "learned": _learned(conn, month),
            "changes": month_changes(conn, month),
        }
        conn.execute("INSERT INTO month_closes (month, summary) VALUES (?, ?)", (month, json.dumps(summary)))
        conn.execute("INSERT INTO month_events (month, event) VALUES (?, 'close')", (month,))
    return month_state(conn, month)


def reopen_month(conn: sqlite3.Connection, month: str) -> dict:
    """Delete a closed month's snapshot and log it. Raises MonthConflict `not_closed`."""
    with write_transaction(conn):
        if month not in closed_months(conn):
            raise MonthConflict("not_closed", f"{month_label(month)} is not closed.")
        conn.execute("DELETE FROM month_closes WHERE month = ?", (month,))
        conn.execute("INSERT INTO month_events (month, event) VALUES (?, 'reopen')", (month,))
    return month_state(conn, month)


def clear_month_state(conn: sqlite3.Connection) -> None:
    """Forget every close and every event (delete-everything and remove-sample-data run this
    first, in their own transaction, so the delete is not stopped by the lock)."""
    conn.execute("DELETE FROM month_closes")
    conn.execute("DELETE FROM month_events")
