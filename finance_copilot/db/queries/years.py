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
under the same category, and the credits claimed as paying a payment of the group back
(_claimed_credits): typed refund, reimbursement or split, through a link or an expense group,
whatever their own category and whenever the payment was made. A transaction is in the year of
its own date and in one evidence group at most: its category puts it in one, or else it can be
claimed by one. A payment waiting on a transfer question counts as not sorted
(common.effective_category_sql), so its category puts it in no group.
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
    cash_verdict,
    guesses_in,
    mark_guesses,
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
    # A close checks nothing, so `guess` takes in closed months. `checkable` is the queue's
    # own answer, which leaves them out: nothing there can be answered.
    threshold = get_confidence_threshold(conn)
    is_guess, guess_params = guess_condition(threshold, closed_months=True)
    can_check, check_params = guess_condition(threshold)
    return {r["id"]: dict(r) for r in conn.execute(
        f"""
        SELECT t.id, date(t.txn_date) AS date, t.amount, t.debit_credit, t.raw_description,
               t.statement_id, t.counterparty_key, t.display_name, t.user_note, t.upi_meta, a.merchant,
               {effective_category_sql("a")} AS category,
               {effective_subcategory_sql("a")} AS subcategory,
               COALESCE({is_guess}, 0) AS guess,
               COALESCE({can_check}, 0) AS checkable
        FROM transactions t
        LEFT JOIN annotations a ON a.transaction_id = t.id
        WHERE date(t.txn_date) BETWEEN ? AND ?
        ORDER BY t.txn_date, t.rowid
        """,
        (*guess_params, *check_params, year["start"], year["end"]),
    )}


def _paybacks(conn: sqlite3.Connection) -> list[sqlite3.Row]:
    """Every (credit, payment it is typed as paying back) of the ledger: a link to the payment,
    or an expense group, where a credit so typed pays back all the group's debits together.
    Oldest credit first, and each credit's payments oldest first."""
    marks = ",".join("?" * len(OFFSET_TYPES))
    return conn.execute(
        f"""
        WITH pays (credit_id, debit_id) AS (
          SELECT txn_a, txn_b FROM transaction_links WHERE link_type IN ({marks})
          UNION
          SELECT txn_b, txn_a FROM transaction_links WHERE link_type IN ({marks})
          UNION
          SELECT p.transaction_id, m.transaction_id
          FROM transaction_group_members p
          JOIN transaction_group_members m ON m.group_id = p.group_id
          WHERE p.txn_type IN ({marks})
        )
        SELECT cr.id AS credit_id, cr.amount AS credit_amount,
               {effective_category_sql("cra", "cr")} AS credit_category,
               {effective_subcategory_sql("cra", "cr")} AS credit_subcategory,
               pd.id AS debit_id, pd.amount AS debit_amount,
               {effective_category_sql("pda", "pd")} AS category,
               {effective_subcategory_sql("pda", "pd")} AS subcategory
        FROM pays
        JOIN transactions cr ON cr.id = pays.credit_id AND cr.debit_credit = 'credit'
        JOIN transactions pd ON pd.id = pays.debit_id AND pd.debit_credit = 'debit'
        LEFT JOIN annotations cra ON cra.transaction_id = cr.id
        LEFT JOIN annotations pda ON pda.transaction_id = pd.id
        ORDER BY cr.txn_date, cr.rowid, pd.txn_date, pd.rowid
        """,
        OFFSET_TYPES * 3,
    ).fetchall()


def _claimed_credits(conn: sqlite3.Connection, group_of) -> dict[str, str]:
    """{credit id: evidence group key} for the credits, of any year, that a link or an expense
    group makes money back on a group's payments. A credit is claimed only when
      - every payment it pays back is in that one group (else nothing says which it is for),
      - its own category puts it in no group (it is listed there, and nowhere else),
      - it is no larger than what is left of those payments, after the credits under the
        group's own category and then the older claimed ones."""
    credits: dict[str, list[sqlite3.Row]] = {}
    for row in _paybacks(conn):
        credits.setdefault(row["credit_id"], []).append(row)

    candidates = []
    for credit_id, payments in credits.items():
        kinds = {group_of(p["category"], p["subcategory"]) for p in payments}
        if len(kinds) != 1 or not (kind := kinds.pop()) or kind[1] != "debit":
            continue
        own = group_of(payments[0]["credit_category"], payments[0]["credit_subcategory"])
        if own is None or own[0] == kind[0]:
            candidates.append((own is None, credit_id, kind[0], payments))
    # Stable, so each half stays oldest first: the certain ones use the payments up first.
    candidates.sort(key=lambda c: c[0])

    claimed: dict[str, str] = {}
    left: dict[str, int] = {}  # paise of each payment not yet paid back
    for by_link_only, credit_id, key, payments in candidates:
        amount = round(payments[0]["credit_amount"] * 100)
        open_ = {p["debit_id"]: left.get(p["debit_id"], round(p["debit_amount"] * 100)) for p in payments}
        if by_link_only:
            if amount > sum(open_.values()):
                continue
            claimed[credit_id] = key
        for debit_id, room in open_.items():
            used = min(amount, room)
            left[debit_id] = room - used
            amount -= used
    return claimed


def evidence(conn: sqlite3.Connection, year: dict) -> list[dict]:
    """The year's evidence groups that have anything in them, items and `came_back` items
    oldest first. An item also carries `line`, the statement line as printed, and `checkable`,
    whether Check can ask about it, which the page's payload leaves out."""
    wanted = _wanted(conn)

    def group_of(category: str, subcategory: str | None) -> tuple[str, str] | None:
        """(key, direction) of the group a category puts a transaction in."""
        for key, _label, direction, name, sub in wanted:
            # One with no subcategory is filed as Other, as the breakdown and the Ledger do.
            if category == name and sub in (None, subcategory or "Other"):
                return key, direction
        return None

    rows = _transactions(conn, year)
    members: dict[str, set[str]] = {}
    for row in rows.values():
        if found := group_of(row["category"], row["subcategory"]):
            members.setdefault(found[0], set()).add(row["id"])
    for credit_id, key in _claimed_credits(conn, group_of).items():
        if credit_id in rows:
            members.setdefault(key, set()).add(credit_id)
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
        "account": row.get("account_label"), "guess": bool(row["guess"]), "checkable": bool(row["checkable"]),
        "line": row["raw_description"],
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
    # As the evidence does: a closed month's guesses are still guesses.
    guesses, guessed = guesses_in(conn, start, end, closed_months=True)
    mark_guesses(days["categories"], days["breakdown"], guessed)
    groups = evidence(conn, year)
    to_check = 0
    for group in groups:
        for item in _all_items(group):
            del item["line"]
            to_check += item.pop("checkable")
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
        "evidence_to_check": to_check,
    }
