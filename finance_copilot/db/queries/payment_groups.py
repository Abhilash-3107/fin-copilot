"""Totals of the payments a filter matches, cut by category, payee, month, account or person.

The payments are exactly the ones list_transactions lists for the same filter. A category
is the effective one and a payee is grouped the way Money Map's top payees are (insights.py),
so a group's totals are the figures those screens show for the same payments. These are
sums of the payments themselves: refunds are not taken off the category they pay back.
"""
from __future__ import annotations

import sqlite3
from collections import Counter

from finance_copilot.db.queries.accounts import account_labels
from finance_copilot.db.queries.common import effective_category_sql
from finance_copilot.db.queries.insights import _merge_merchant_keys
from finance_copilot.db.queries.payee import payee_labels
from finance_copilot.db.queries.people import _txn_vpa, list_people, person_token_matches
from finance_copilot.db.queries.transactions import _filter_conditions

GROUPINGS = ("category", "payee", "month", "account", "person")

NO_PAYEE = "No payee"
NO_PERSON = "Nobody in People"


def group_payments(conn: sqlite3.Connection, group_by: str, **filters) -> list[dict]:
    """[{id, name, count, money_in, money_out}], months newest first, everything else with
    the most money first. `id` is the account's or person's id, or the month; None for a
    category or a payee, which go by name, and for payments that belong to no group.

    Every payment is in exactly one group, except by person: a payment that matches two
    people is counted under both."""
    conditions, params = _filter_conditions(conn, **filters)
    where = f" WHERE {' AND '.join(conditions)}" if conditions else ""
    rows = conn.execute(
        f"""
        SELECT t.amount, t.debit_credit, t.counterparty_key, t.raw_description, t.upi_meta, a.merchant,
               strftime('%Y-%m', t.txn_date) AS month, {effective_category_sql("a")} AS category,
               UPPER(COALESCE(t.counterparty_key, a.merchant)) AS payee_key,
               (SELECT account_id FROM statements WHERE id = t.statement_id) AS account_id
        FROM transactions t
        LEFT JOIN annotations a ON a.transaction_id = t.id{where}
        """,
        params,
    ).fetchall()

    totals: dict[tuple, dict] = {}
    for groups, row in zip(_groups_of(conn, group_by, rows), rows, strict=True):
        for key in groups:
            entry = totals.setdefault(key, {"count": 0, "money_in": 0.0, "money_out": 0.0})
            entry["count"] += 1
            entry["money_out" if row["debit_credit"] == "debit" else "money_in"] += row["amount"]
    out = [
        {"id": key[0], "name": key[1], "count": t["count"],
         "money_in": round(t["money_in"], 2), "money_out": round(t["money_out"], 2)}
        for key, t in totals.items()
    ]
    if group_by == "month":
        return sorted(out, key=lambda g: g["id"], reverse=True)
    return sorted(out, key=lambda g: (-(g["money_in"] + g["money_out"]), g["name"]))


def _groups_of(conn: sqlite3.Connection, group_by: str, rows: list[sqlite3.Row]) -> list[list[tuple]]:
    """The (id, name) of each row's groups, in the order of the rows."""
    if group_by == "category":
        return [[(None, r["category"])] for r in rows]
    if group_by == "month":
        return [[(r["month"], r["month"])] for r in rows]
    if group_by == "account":
        labels = account_labels(conn)
        return [[(r["account_id"], labels.get(r["account_id"], "Other statements"))] for r in rows]
    if group_by == "person":
        people = [(p, (p["upi"] or "").strip().lower()) for p in list_people(conn)]
        people = [(p, token) for p, token in people if token]
        out = []
        for r in rows:
            line, vpa = (r["raw_description"] or "").lower(), _txn_vpa(r["upi_meta"])
            out.append([
                (p["id"], p["name"]) for p, token in people
                if person_token_matches(token, vpa, r["counterparty_key"], line)
            ] or [(None, NO_PERSON)])
        return out
    if group_by == "payee":
        return _payees_of(conn, rows)
    raise ValueError(f"unknown grouping {group_by!r}")


def _payees_of(conn: sqlite3.Connection, rows: list[sqlite3.Row]) -> list[list[tuple]]:
    canonical = _merge_merchant_keys([r["payee_key"] for r in rows if r["payee_key"]])
    labels = payee_labels(conn, [r["counterparty_key"] for r in rows if r["counterparty_key"]])
    names: dict[str, Counter] = {}
    for r in rows:
        if r["payee_key"]:
            name = labels.get(r["counterparty_key"]) or (r["merchant"] or r["payee_key"]).strip()
            names.setdefault(canonical[r["payee_key"]], Counter())[name] += 1
    chosen = {key: min(c.items(), key=lambda kv: (-kv[1], kv[0]))[0] for key, c in names.items()}
    # Two payees can go by one name; the key keeps them apart until the ids are dropped.
    return [
        [(None, chosen[canonical[r["payee_key"]]], canonical[r["payee_key"]])] if r["payee_key"]
        else [(None, NO_PAYEE)]
        for r in rows
    ]
