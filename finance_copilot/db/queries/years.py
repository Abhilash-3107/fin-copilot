"""A year of the ledger, and the payments that are its evidence. Read only.

A year has a key: "2026-27" is 1 April 2026 to 31 March 2027 (financial), "2026" is the
calendar year. Nothing here defines a figure of its own: the money figures are
insights.summarize_days over the year, each month's are the verdict of that month, its
status is Money Map's (habits.month_status) and the top payees are insights.top_merchants,
all over all accounts.

Evidence is what was paid (or came in) under a few categories, gross: each item is a line on a
statement, and a group's total is the plain sum of its items, which is what the Transactions
page totals for the same days and categories. Nothing is netted. Money that came back under
the same category (a credit in a group of payments) is said beside the total as `came_back`,
never taken off it. A payment waiting on a transfer question counts as not sorted
(common.effective_category_sql), so it is in no group.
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


def evidence(conn: sqlite3.Connection, year: dict) -> list[dict]:
    """The year's evidence groups that have anything in them, items oldest first. An item also
    carries `line`, the statement line as printed, which the page's payload leaves out."""
    wanted = _wanted(conn)
    categories = sorted({category for _k, _l, _d, category, _s in wanted})
    if not categories:
        return []
    is_guess, guess_params = guess_condition(get_confidence_threshold(conn))
    rows = [dict(r) for r in conn.execute(
        f"""
        SELECT * FROM (
          SELECT t.id, date(t.txn_date) AS date, t.amount, t.debit_credit, t.raw_description,
                 t.statement_id, t.counterparty_key, t.display_name, t.user_note, t.upi_meta, a.merchant,
                 {effective_category_sql("a")} AS category,
                 {effective_subcategory_sql("a")} AS subcategory,
                 COALESCE({is_guess}, 0) AS guess
          FROM transactions t
          LEFT JOIN annotations a ON a.transaction_id = t.id
          WHERE date(t.txn_date) BETWEEN ? AND ?
          ORDER BY t.txn_date, t.rowid
        ) WHERE category IN ({",".join("?" * len(categories))})
        """,
        (*guess_params, year["start"], year["end"], *categories),
    )]
    matched: dict[str, list[dict]] = {}
    for row in rows:
        for key, _label, _direction, category, subcategory in wanted:
            # A payment with none is filed as Other, as the breakdown and the Ledger do.
            if row["category"] == category and subcategory in (None, row["subcategory"] or "Other"):
                matched.setdefault(key, []).append(row)
                break
    with_account(conn, with_payee(conn, [r for mine in matched.values() for r in mine]))

    groups = []
    for key, label, _ids, direction in _GROUPS:
        if not (mine := matched.get(key)):
            continue
        items = [_item(r) for r in mine if r["debit_credit"] == direction]
        group = {
            "key": key, "label": label, "direction": direction,
            "total": round(sum((i["amount"] for i in items), 0.0), 2),
            "count": len(items), "guesses": sum(i["guess"] for i in items), "items": items,
        }
        back = [r["amount"] for r in mine if direction == "debit" and r["debit_credit"] == "credit"]
        if back:
            group["came_back"] = {"total": round(sum(back), 2), "count": len(back)}
        if items or back:
            groups.append(group)
    return groups


def _item(row: dict) -> dict:
    meta = json.loads(row["upi_meta"]) if row["upi_meta"] else {}
    return {
        "id": row["id"], "date": row["date"], "payee": row["payee"], "amount": row["amount"],
        "category": row["category"], "subcategory": row["subcategory"], "ref": meta.get("ref"),
        "account": row.get("account_label"), "guess": bool(row["guess"]), "line": row["raw_description"],
    }


def summarize_year(conn: sqlite3.Connection, year: dict) -> dict:
    """GET /api/years/{key}: the year's figures over all accounts."""
    start, end = year["start"], year["end"]
    days = summarize_days(conn, start, end)
    guesses, _guessed = _guesses(conn, start, end)
    groups = evidence(conn, year)
    for group in groups:
        for item in group["items"]:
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
