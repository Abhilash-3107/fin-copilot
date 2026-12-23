"""A year of the ledger, and the payments that are its evidence. Read only.

A year has a key: "2026-27" is 1 April 2026 to 31 March 2027 (financial), "2026" is the
calendar year. Nothing here defines a figure of its own: the money figures are
insights.summarize_days over the year, each month's are the verdict of that month, its
status is Money Map's (habits.month_status) and the top payees are insights.top_merchants,
all over all accounts.

Evidence is what was paid (or came in) under a few categories, gross: each item is a line on a
statement, and a group's total is the plain sum of its items, which is what the Transactions
page totals for the same days and categories. Nothing is netted: money that went the other way
is said beside the total as `came_back`, never taken off it. That is the opposite direction
under the same category, and any credit typed refund, reimbursement or split that pays back a
payment of the group, whatever its own category and whenever the payment was made: through a
link to the payment, or through an expense group whose every debit is in that one evidence
group (in a mixed one nothing says which payment the money is for). Each transaction is once
in a group, in the year of its own date. A payment waiting on a transfer
question counts as not sorted (common.effective_category_sql), so its category puts it in no
group.
"""
from __future__ import annotations

import json
import re
import sqlite3

from finance_copilot import clock
from finance_copilot.db.queries.accounts import with_account
from finance_copilot.db.queries.annotations import guess_condition
from finance_copilot.db.queries.app_settings import get_confidence_threshold
from finance_copilot.db.queries.common import (
    ALL_ACCOUNTS,
    effective_category_sql,
    effective_subcategory_sql,
)
from finance_copilot.db.queries.coverage import statement_spans
from finance_copilot.db.queries.habits import month_status
from finance_copilot.db.queries.insights import (
    OFFSET_TYPES,
    _guesses,
    cash_verdict,
    summarize_days,
    top_merchants,
)
from finance_copilot.db.queries.months import month_bounds
from finance_copilot.db.queries.payee import with_payee
from finance_copilot.db.queries.transactions import payment_months

# The month a financial year starts in. actions/filters.Period assumes the same one.
_FIRST_MONTH = 4
_KEY = re.compile(r"([12][0-9]{3})(?:-([0-9]{2}))?")
_TOP_PAYEES = 5

# (key, label, category ids, direction), in the order shown. An id is a top-level category
# (every subcategory of it) or a subcategory. Ids stay when a name is edited.
_GROUPS = (
    ("rent", "Rent", ("cat_housing_rent",), "debit"),
    ("health_insurance", "Health insurance", ("cat_health_insurance",), "debit"),
    ("insurance", "Other insurance", ("cat_fin_insurance",), "debit"),
    ("investments", "Investments", ("cat_investments",), "debit"),
    ("donations", "Donations", ("cat_gift_charity", "cat_gift_religious"), "debit"),
    ("education", "Education fees", ("cat_edu_fees",), "debit"),
    ("tax", "Tax paid", ("cat_fin_tax",), "debit"),
    ("salary", "Salary", ("cat_inc_salary",), "credit"),
    ("interest", "Interest and dividends", ("cat_inc_interest",), "credit"),
)


def _year(first: int, financial: bool) -> dict:
    if not financial:
        return {"key": str(first), "start": f"{first}-01-01", "end": f"{first}-12-31", "kind": "calendar"}
    end = month_bounds(f"{first + 1}-{_FIRST_MONTH - 1:02d}")[1]
    return {
        "key": f"{first}-{(first + 1) % 100:02d}", "start": f"{first}-{_FIRST_MONTH:02d}-01", "end": end,
        "kind": "financial",
    }


def parse_year(key: str) -> dict | None:
    """{key, start, end, kind} of a year's key, or None when it is not one."""
    match = _KEY.fullmatch(key)
    if not match:
        return None
    year = _year(int(match[1]), match[2] is not None)
    return year if year["key"] == key else None


def list_years(conn: sqlite3.Connection) -> list[dict]:
    """Every year with a transaction in it: financial years first, each kind newest first."""
    months = payment_months(conn)
    financial = {int(m[:4]) - (int(m[5:7]) < _FIRST_MONTH) for m in months}
    calendar_years = {int(m[:4]) for m in months}
    return [_year(y, True) for y in sorted(financial, reverse=True)] + [
        _year(y, False) for y in sorted(calendar_years, reverse=True)
    ]


def _months_of(year: dict) -> list[str]:
    first = int(year["start"][:4]) * 12 + int(year["start"][5:7]) - 1
    return [f"{i // 12}-{i % 12 + 1:02d}" for i in range(first, first + 12)]


def _months(conn: sqlite3.Connection, year: dict) -> list[dict]:
    """The year's months, without those still to come (unless something is already dated there,
    so that the months always add up to the year)."""
    today = clock.today()
    paid = set(payment_months(conn))
    spans = statement_spans(conn)
    found = []
    for month in _months_of(year):
        first, last = month_bounds(month)
        if first > today.isoformat() and month not in paid:
            continue
        status, _short = month_status(month, paid, spans, today)
        verdict = cash_verdict(conn, [(ALL_ACCOUNTS, first, last)])
        found.append({
            "month": month, "status": status,
            **{key: verdict[key] for key in ("money_in", "money_out", "invested")},
        })
    return found


def _wanted(conn: sqlite3.Connection) -> list[tuple[str, str, str, str, set[str] | None]]:
    """Per group and category id: (key, label, direction, category name, subcategory name or
    None for any). Names are read by id, as they are spelled now; an id that is gone (merged
    into another) asks for nothing."""
    names = {r["id"]: r for r in conn.execute("SELECT id, name, parent_id FROM categories")}
    wanted = []
    for key, label, ids, direction in _GROUPS:
        for category_id in ids:
            if not (row := names.get(category_id)):
                continue
            if row["parent_id"] is None:
                wanted.append((key, label, direction, row["name"], None))
            else:
                wanted.append((key, label, direction, names[row["parent_id"]]["name"], row["name"]))
    return wanted


def _transactions(conn: sqlite3.Connection, year: dict) -> dict[str, dict]:
    """Every transaction of the year by id, oldest first, as evidence reads one."""
    is_guess, guess_params = guess_condition(get_confidence_threshold(conn))
    return {r["id"]: dict(r) for r in conn.execute(
        f"""
        SELECT t.id, date(t.txn_date) AS date, t.amount, t.debit_credit, t.raw_description,
               t.statement_id, t.counterparty_key, t.display_name, t.user_note, t.upi_meta, a.merchant,
               {effective_category_sql("a")} AS category,
               {effective_subcategory_sql("a")} AS subcategory,
               COALESCE({is_guess}, 0) AS guess
        FROM transactions t
        LEFT JOIN annotations a ON a.transaction_id = t.id
        WHERE date(t.txn_date) BETWEEN ? AND ?
        ORDER BY t.txn_date, t.rowid
        """,
        (*guess_params, year["start"], year["end"]),
    )}


def _linked_credits(conn: sqlite3.Connection, year: dict) -> list[sqlite3.Row]:
    """(credit_id, category, subcategory) for each credit of the year linked as paying back a
    payment, with that payment's category. The payment may be of any year."""
    marks = ",".join("?" * len(OFFSET_TYPES))
    return conn.execute(
        f"""
        SELECT c.id AS credit_id, {effective_category_sql("a")} AS category,
               {effective_subcategory_sql("a")} AS subcategory
        FROM transaction_links l
        JOIN transactions c ON c.id IN (l.txn_a, l.txn_b) AND c.debit_credit = 'credit'
        JOIN transactions t ON t.id IN (l.txn_a, l.txn_b) AND t.debit_credit = 'debit'
        LEFT JOIN annotations a ON a.transaction_id = t.id
        WHERE l.link_type IN ({marks}) AND date(c.txn_date) BETWEEN ? AND ?
        """,
        (*OFFSET_TYPES, year["start"], year["end"]),
    ).fetchall()


def _expense_group_members(conn: sqlite3.Connection, year: dict) -> dict[str, list[sqlite3.Row]]:
    """By expense group, every member of those that have a credit of the year typed as paying
    back: (id, debit_credit, txn_type, in_year, category, subcategory)."""
    marks = ",".join("?" * len(OFFSET_TYPES))
    found: dict[str, list[sqlite3.Row]] = {}
    for row in conn.execute(
        f"""
        SELECT m.group_id, m.txn_type, t.id, t.debit_credit, date(t.txn_date) BETWEEN ? AND ? AS in_year,
               {effective_category_sql("a")} AS category, {effective_subcategory_sql("a")} AS subcategory
        FROM transaction_group_members m
        JOIN transactions t ON t.id = m.transaction_id
        LEFT JOIN annotations a ON a.transaction_id = t.id
        WHERE m.group_id IN (
          SELECT p.group_id FROM transaction_group_members p
          JOIN transactions c ON c.id = p.transaction_id
          WHERE c.debit_credit = 'credit' AND p.txn_type IN ({marks}) AND date(c.txn_date) BETWEEN ? AND ?
        )
        """,
        (year["start"], year["end"], *OFFSET_TYPES, year["start"], year["end"]),
    ):
        found.setdefault(row["group_id"], []).append(row)
    return found


def evidence(conn: sqlite3.Connection, year: dict) -> list[dict]:
    """The year's evidence groups that have anything in them, items and `came_back` items
    oldest first. An item also carries `line`, the statement line as printed, which the page's
    payload leaves out."""
    wanted = _wanted(conn)

    def group_of(row) -> tuple[str, str] | None:
        """(key, direction) of the group a transaction's category puts it in."""
        for key, _label, direction, category, subcategory in wanted:
            # One with no subcategory is filed as Other, as the breakdown and the Ledger do.
            if row["category"] == category and subcategory in (None, row["subcategory"] or "Other"):
                return key, direction
        return None

    rows = _transactions(conn, year)
    members: dict[str, set[str]] = {}
    for row in rows.values():
        if found := group_of(row):
            members.setdefault(found[0], set()).add(row["id"])
    for link in _linked_credits(conn, year):
        # A linked credit pays back a payment, so it says nothing about a group of money in.
        if (found := group_of(link)) and found[1] == "debit":
            members.setdefault(found[0], set()).add(link["credit_id"])
    for shared in _expense_group_members(conn, year).values():
        paid = {group_of(m) for m in shared if m["debit_credit"] == "debit"}
        if len(paid) == 1 and (found := paid.pop()) and found[1] == "debit":
            members.setdefault(found[0], set()).update(
                m["id"] for m in shared
                if m["debit_credit"] == "credit" and m["in_year"] and m["txn_type"] in OFFSET_TYPES
            )
    listed = set().union(*members.values())
    with_account(conn, with_payee(conn, [r for i, r in rows.items() if i in listed]))

    groups = []
    for key, label, _ids, direction in _GROUPS:
        if not (ids := members.get(key)):
            continue
        items, back = [], []
        for txn_id, row in rows.items():
            if txn_id in ids:
                (items if row["debit_credit"] == direction else back).append(_item(row))
        group = {
            "key": key, "label": label, "direction": direction, "total": _total(items),
            "count": len(items), "guesses": sum(i["guess"] for i in items), "items": items,
        }
        if back:
            group["came_back"] = {"total": _total(back), "count": len(back), "items": back}
        groups.append(group)
    return groups


def _total(items: list[dict]) -> float:
    return round(sum((i["amount"] for i in items), 0.0), 2)


def _item(row: dict) -> dict:
    meta = json.loads(row["upi_meta"]) if row["upi_meta"] else {}
    return {
        "id": row["id"], "date": row["date"], "payee": row["payee"], "amount": row["amount"],
        "category": row["category"], "subcategory": row["subcategory"], "ref": meta.get("ref"),
        "account": row.get("account_label"), "guess": bool(row["guess"]), "line": row["raw_description"],
    }


def _all_items(group: dict) -> list[dict]:
    return group["items"] + group.get("came_back", {}).get("items", [])


def evidence_rows(conn: sqlite3.Connection, year: dict) -> list[tuple[dict, dict, str]]:
    """(group, item, "Out" or "In") for every transaction of the evidence, came_back included,
    oldest first within its group."""
    rows = []
    for group in evidence(conn, year):
        other = "credit" if group["direction"] == "debit" else "debit"
        back = group.get("came_back", {}).get("items", [])
        found = [(i, group["direction"]) for i in group["items"]] + [(i, other) for i in back]
        rows += [
            (group, item, "Out" if way == "debit" else "In")
            for item, way in sorted(found, key=lambda pair: pair[0]["date"])
        ]
    return rows


def summarize_year(conn: sqlite3.Connection, year: dict) -> dict:
    """GET /api/years/{key}: the year's figures over all accounts."""
    start, end = year["start"], year["end"]
    days = summarize_days(conn, start, end)
    guesses, _guessed = _guesses(conn, start, end)
    groups = evidence(conn, year)
    for group in groups:
        for item in _all_items(group):
            del item["line"]
    return {
        **year,
        "so_far": end >= clock.today().isoformat(),
        "count": conn.execute(
            "SELECT COUNT(*) FROM transactions WHERE date(txn_date) BETWEEN ? AND ?", (start, end)
        ).fetchone()[0],
        **days,
        "guesses": {"count": guesses["count"], "money_out": guesses["money_out"]},
        "months": _months(conn, year),
        "top_payees": [
            {key: payee[key] for key in ("name", "keys", "count", "total")}
            for payee in top_merchants(conn, start, end, limit=_TOP_PAYEES)
        ],
        "evidence": groups,
    }
