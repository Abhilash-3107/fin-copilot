"""What Money Map shows over time: the months of a window side by side.

Nothing here defines a figure. Each month is the verdict, the category rows and the
reconciling rows of db/queries/insights over that month, so it equals what
summarize_insights says of it, and its rows add up to its Out. On top of those:

- The window is the calendar months that end at the latest month with payments (of the
  account in view), none before the first. A month is `missing` (no payments and no
  statement), `partial` (not over, or no account's statements reach its last day) or
  `complete`. Averages, changes and findings read complete months only.
- Averages are rounded to the cent, and the average rows are rounded so that they add
  up to the average Out exactly.
- `recent` is the mean of the last three complete months and `earlier` of the complete
  ones before them, both within the last twelve months whatever the window, so the two
  windows agree on what has changed.
- Every finding is a plain rule and carries its numbers. No sentences: the page words them.
"""
from __future__ import annotations

import calendar
import sqlite3
from datetime import date

from finance_copilot import clock
from finance_copilot.db.queries.common import ALL_ACCOUNTS, UNCATEGORIZED, account_scope_sql
from finance_copilot.db.queries.coverage import statement_spans
from finance_copilot.db.queries.insights import (
    OUT_EXCLUDED_CATEGORIES,
    _categories_for_range,
    _merchants,
    _out_breakdown,
    _recurring,
    _spend_offsets,
    _verdict,
)

_LOOKBACK = 12  # months `earlier` reaches back, and the longest window
_RECENT = 3
_PAYEES = 5
# The category whose payees explain each row outside the categories. The refunds line is
# not a kind of spending: it has no payees, explains no month and is not a category.
_EXTRA_CATEGORIES = {"transfers": ("Transfers",), "other": ("Income",)}
_PAID_BACK = ("extra", "paid_back")


def _cents(value: float) -> int:
    return round(value * 100)


def _mean(total: int, n: int) -> int:
    """total / n to the nearest whole cent, halves up."""
    return (2 * total + n) // (2 * n)


def _apportion(totals: dict, n: int) -> dict:
    """Each total / n in whole cents, adding up to the rounded mean of their sum: round
    down, then give the cents left over to the largest remainders."""
    shares = {key: total // n for key, total in totals.items()}
    left = _mean(sum(totals.values()), n) - sum(shares.values())
    for key in sorted(totals, key=lambda k: (-(totals[k] % n), k))[:left]:
        shares[key] += 1
    return shares


def _calendar_months(last: str, count: int) -> list[str]:
    """`count` months ending at `last`, oldest first."""
    index = int(last[:4]) * 12 + int(last[5:7]) - 1
    return [f"{i // 12}-{i % 12 + 1:02d}" for i in range(index - count + 1, index + 1)]


def _bounds(month: str) -> tuple[str, str]:
    return f"{month}-01", f"{month}-{calendar.monthrange(int(month[:4]), int(month[5:7]))[1]:02d}"


def _month(
    conn: sqlite3.Connection, month: str, account_id: str | None, offsets: dict, paid: set, spans: list, today: date
) -> dict:
    first, last = _bounds(month)
    if month not in paid and not any(s["start"] <= last and s["end"] >= first for s in spans):
        return {"month": month, "status": "missing", "money_in": 0.0, "money_out": 0.0, "invested": 0.0, "rows": []}
    windows = [(account_id or ALL_ACCOUNTS, first, last)]
    verdict = _verdict(conn, windows)
    categories = _categories_for_range(conn, windows, offsets)
    breakdown = _out_breakdown(conn, first, last, categories, verdict["money_out"], account_id)
    rows = sorted(
        (
            {"key": name, "label": name, "kind": "category", "total": data["net"]}
            for name, data in categories.items()
            if data["net"]
        ),
        key=lambda r: (-r["total"], r["key"]),
    )
    rows += [{"key": e["key"], "label": e["label"], "kind": "extra", "total": e["total"]} for e in breakdown["extras"]]
    reached = any(s["start"] <= last <= s["end"] for s in spans)
    over = date.fromisoformat(last) < today
    return {
        "month": month,
        "status": "complete" if over and reached else "partial",
        "money_in": verdict["money_in"],
        "money_out": verdict["money_out"],
        "invested": verdict["invested"],
        "rows": rows,
    }


def _row_totals(months: list[dict]) -> dict[tuple[str, str], int]:
    """{(kind, key): cents} summed over the months."""
    totals: dict[tuple[str, str], int] = {}
    for month in months:
        for row in month["rows"]:
            key = (row["kind"], row["key"])
            totals[key] = totals.get(key, 0) + _cents(row["total"])
    return totals


def _average(complete: list[dict], labels: dict) -> dict | None:
    if not complete:
        return None
    n = len(complete)
    money_in = _mean(sum(_cents(m["money_in"]) for m in complete), n)
    rows = _apportion(_row_totals(complete), n)
    money_out = _mean(sum(_cents(m["money_out"]) for m in complete), n)
    not_spent = money_in - money_out
    return {
        "money_in": money_in / 100,
        "money_out": money_out / 100,
        "not_spent": not_spent / 100,
        "not_spent_share": round(not_spent / money_in, 4) if money_in > 0 else None,
        "rows": [
            {"key": key, "label": labels[kind, key], "kind": kind, "total": cents / 100}
            for (kind, key), cents in sorted(rows.items(), key=lambda kv: (kv[0][0], -kv[1], kv[0][1]))
            if cents
        ],
    }


def _category_trends(
    window: list[dict], lookback: list[dict], average: dict | None, labels: dict
) -> list[dict]:
    """Each kind of spending with its window average and what changed lately."""
    complete = [m for m in lookback if m["status"] == "complete"]
    recent_months, earlier_months = complete[-_RECENT:], complete[:-_RECENT]
    averages = {(r["kind"], r["key"]): r["total"] for r in average["rows"]} if average else {}
    keys = set(_row_totals(window)) | (set(_row_totals(complete)) if earlier_months else set())
    keys.discard(_PAID_BACK)
    recent_totals, earlier_totals = _row_totals(recent_months), _row_totals(earlier_months)

    items = []
    for kind, key in keys:
        item = {
            "key": key, "label": labels[kind, key], "kind": kind,
            "average": averages.get((kind, key), 0.0) if average else None,
            "recent": None, "earlier": None, "change": None, "moved": None,
        }
        if earlier_months:  # so there are three recent ones too
            recent = _mean(recent_totals.get((kind, key), 0), len(recent_months))
            earlier = _mean(earlier_totals.get((kind, key), 0), len(earlier_months))
            change = recent - earlier
            item.update(recent=recent / 100, earlier=earlier / 100, change=change / 100)
            if average:
                # A tenth of what it was, and a hundredth of a month's spending: no amount
                # of money is written here, so it holds in any currency.
                item["moved"] = (
                    change != 0
                    and abs(change) * 10 >= abs(earlier)
                    and abs(change) * 100 >= _cents(average["money_out"])
                )
        if average is None or item["average"] or item["recent"] or item["earlier"]:
            items.append(item)
    items.sort(key=lambda i: (-(i["average"] or 0.0), i["key"]))
    return items


def _unusual(complete: list[dict], average: dict | None, labels: dict) -> list[dict]:
    """For each complete month, how far it is from the average and the rows that moved it
    that way, largest first."""
    if len(complete) < 2:
        return []
    usual = {(r["kind"], r["key"]): _cents(r["total"]) for r in average["rows"]}
    out = []
    for month in complete:
        difference = _cents(month["money_out"]) - _cents(average["money_out"])
        totals = _row_totals([month])
        moved = []
        for key in set(totals) | set(usual):
            delta = totals.get(key, 0) - usual.get(key, 0)
            if key != _PAID_BACK and delta * difference > 0:
                moved.append((delta, key))
        moved.sort(key=lambda item: (-abs(item[0]), item[1]))
        out.append({
            "month": month["month"],
            "money_out": month["money_out"],
            "difference": difference / 100,
            "rows": [
                {
                    "key": key[1], "label": labels[key], "kind": key[0],
                    "total": totals.get(key, 0) / 100, "average": usual.get(key, 0) / 100,
                    "difference": delta / 100,
                }
                for delta, key in moved[:_PAYEES]
            ],
        })
    return out


def _findings(categories: list[dict], unusual: list[dict], average: dict | None, recurring: list[dict]) -> list[dict]:
    findings = []
    rising = [
        c for c in categories
        if c["moved"] and c["change"] > 0 and c["kind"] == "category" and c["key"] != UNCATEGORIZED
    ]
    if rising:
        top = max(rising, key=lambda c: c["change"])
        findings.append({"type": "rising", **{k: top[k] for k in ("key", "label", "recent", "earlier", "change")}})
    if unusual and average["money_out"] > 0:
        for month in reversed(unusual):
            if _cents(month["money_out"]) * 10 >= _cents(average["money_out"]) * 11:
                findings.append({
                    "type": "unusual_month", "month": month["month"], "money_out": month["money_out"],
                    "average": average["money_out"], "difference": month["difference"], "rows": month["rows"][:2],
                })
                break
    committed = [i for i in recurring if i["spending"] and i["yearly"] is not None]
    if committed:
        monthly = sum(i["amount"] for i in committed)
        findings.append({"type": "recurring_total", "monthly": monthly, "yearly": monthly * 12, "count": len(committed)})
    return findings


def habits(conn: sqlite3.Connection, months: int = 6, account_id: str | None = None) -> dict:
    """Money Map's figures over the last `months` calendar months (module docstring)."""
    scope, scope_params = account_scope_sql(account_id)
    paid = {
        r[0] for r in conn.execute(
            f"SELECT DISTINCT strftime('%Y-%m', t.txn_date) FROM transactions t WHERE 1 = 1{scope}", scope_params
        )
    }
    if not paid:
        return {
            "months": [], "average": None, "categories": [], "unusual": [], "recurring": [], "frequent": [],
            "findings": [], "enough": {"complete": 0, "compare": False, "trends": False},
        }
    latest = max(paid)
    spans = [s for items in statement_spans(conn, account_id).values() for s in items]
    offsets, _settled = _spend_offsets(conn)
    today = clock.today()
    lookback = [
        _month(conn, m, account_id, offsets, paid, spans, today)
        for m in _calendar_months(latest, _LOOKBACK)
        if m >= min(paid)
    ]
    window = lookback[-months:]
    complete = [m for m in window if m["status"] == "complete"]
    labels = {(r["kind"], r["key"]): r["label"] for m in lookback for r in m["rows"]}

    average = _average(complete, labels)
    categories = _category_trends(window, lookback, average, labels)
    start, end = _bounds(window[0]["month"])[0], _bounds(latest)[1]
    for item in categories:
        names = (item["key"],) if item["kind"] == "category" else _EXTRA_CATEGORIES[item["key"]]
        item["payees"] = [
            {"label": p["name"], "keys": p["keys"], "count": p["count"], "total": p["total"]}
            for p in _merchants(conn, start, end, account_id, categories=names, limit=_PAYEES)
        ]

    newest = conn.execute(f"SELECT MAX(t.txn_date) FROM transactions t WHERE 1 = 1{scope}", scope_params).fetchone()[0]
    recurring = [
        {
            **item,
            "yearly": item["amount"] * 12 if item["active"] and item["cadence"] == "monthly" else None,
            # An investment is a commitment but not spending, so no total of spending takes it.
            "spending": item["category"] not in OUT_EXCLUDED_CATEGORIES,
        }
        for item in _recurring(conn, newest, account_id, latest)
    ]
    unusual = _unusual(complete, average, labels)
    return {
        "months": window,
        "average": average,
        "categories": categories,
        "unusual": unusual,
        "recurring": recurring,
        "frequent": [
            {"label": p["name"], "keys": p["keys"], "count": p["count"], "total": p["total"]}
            for p in _merchants(conn, start, end, account_id, by="count")
        ],
        "findings": _findings(categories, unusual, average, recurring),
        "enough": {"complete": len(complete), "compare": len(complete) >= 2, "trends": len(complete) >= 3},
    }
