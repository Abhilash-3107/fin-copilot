"""What Money Map shows over time: the months of a window side by side.

A month's figures are those of db/queries/insights over that month: the verdict, the
category rows and the reconciling rows, so they equal what summarize_insights says of it
and the rows add up to its Out. What is worked out here, on top of those:

- The window is the calendar months that end at the latest month with payments (of the
  account in view), none before the first. A month is `missing` (no payments and no
  statement), `complete` (over, and one account's statements reach from its first day to
  its last) or `partial`. Averages, changes and findings read complete months only.
- Averages are rounded to the cent, and the average rows are rounded so that they add
  up to the average Out exactly.
- The lookback is the last twelve months, whatever the window. `enough` counts its
  complete months; `recent` is the mean of the last three of them, `earlier` of the ones
  before, and `moved` measures the change against its average month. So what has changed
  is the same in both windows.
- A month's `unusual` rows add up to its difference from the window's average: the five
  largest and one `rest` row for the others.
- Payees are merged within each list by itself (insights.top_merchants).
- Every finding is a plain rule and carries its numbers. No sentences: the page words them.
"""
from __future__ import annotations

import sqlite3
from datetime import date

from finance_copilot import clock
from finance_copilot.db.queries.common import ALL_ACCOUNTS, UNCATEGORIZED, account_scope_sql
from finance_copilot.db.queries.coverage import covered_ranges, statement_spans
from finance_copilot.db.queries.insights import (
    EXTRA_ROWS,
    OUT_EXCLUDED_CATEGORIES,
    cash_verdict,
    out_breakdown,
    recurring_charges,
    spend_by_category,
    spend_offsets,
    top_merchants,
)
from finance_copilot.db.queries.months import month_bounds

_LOOKBACK = 12  # months `earlier` reaches back, and the longest window
_RECENT = 3
_LISTED = 5  # payees of a category, and rows of an unusual month before `rest`
_PAID_BACK = ("extra", "paid_back")  # the refunds line: no kind of spending, so no category
_REST = ("rest", "rest")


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


def _month(
    conn: sqlite3.Connection, month: str, account_id: str | None, offsets: dict, paid: set, spans: dict, today: date
) -> dict:
    first, last = month_bounds(month)
    # What each account's statements cover of the month.
    covered = [covered_ranges(items, first, last) for items in spans.values()]
    if month not in paid and not any(covered):
        return {"month": month, "status": "missing", "money_in": 0.0, "money_out": 0.0, "invested": 0.0, "rows": []}
    windows = [(account_id or ALL_ACCOUNTS, first, last)]
    verdict = cash_verdict(conn, windows)
    categories = spend_by_category(conn, windows, offsets)
    breakdown = out_breakdown(conn, first, last, categories, verdict["money_out"], account_id)
    rows = sorted(
        (
            {"key": name, "label": name, "kind": "category", "total": data["net"]}
            for name, data in categories.items()
            if data["net"]
        ),
        key=lambda r: (-r["total"], r["key"]),
    )
    rows += [{"key": e["key"], "label": e["label"], "kind": "extra", "total": e["total"]} for e in breakdown["extras"]]
    whole = [(first, last)] in covered
    over = date.fromisoformat(last) < today
    return {
        "month": month,
        "status": "complete" if over and whole else "partial",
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
    """Each kind of spending with its window average and what changed lately. `lookback` is
    the complete months of the last twelve."""
    recent_months, earlier_months = lookback[-_RECENT:], lookback[:-_RECENT]
    averages = {(r["kind"], r["key"]): r["total"] for r in average["rows"]} if average else {}
    keys = set(_row_totals(window)) | (set(_row_totals(lookback)) if earlier_months else set())
    keys.discard(_PAID_BACK)
    recent_totals, earlier_totals = _row_totals(recent_months), _row_totals(earlier_months)
    usual_out = _mean(sum(_cents(m["money_out"]) for m in lookback), len(lookback)) if earlier_months else 0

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
            # A tenth of what it was, and a hundredth of a month's spending: no amount
            # of money is written here, so it holds in any currency.
            item["moved"] = (
                change != 0 and abs(change) * 10 >= abs(earlier) and abs(change) * 100 >= usual_out
            )
        if average is None or item["average"] or item["recent"] or item["earlier"]:
            items.append(item)
    items.sort(key=lambda i: (-(i["average"] or 0.0), i["key"]))
    return items


def _moves(month: dict, average: dict, labels: dict) -> list[dict]:
    """Every row in which the month differs from the average, largest difference first.
    Their differences add up to the month's."""
    usual = {(r["kind"], r["key"]): _cents(r["total"]) for r in average["rows"]}
    totals = _row_totals([month])
    moved = [(totals.get(key, 0) - usual.get(key, 0), key) for key in set(totals) | set(usual)]
    return [
        {
            "key": key[1], "label": labels[key], "kind": key[0], "total": totals.get(key, 0) / 100,
            "average": usual.get(key, 0) / 100, "difference": delta / 100,
        }
        for delta, key in sorted(moved, key=lambda item: (-abs(item[0]), item[1]))
        if delta
    ]


def _with_rest(rows: list[dict]) -> list[dict]:
    """The largest rows, and the others as one."""
    if len(rows) <= _LISTED:
        return rows
    others = rows[_LISTED:]
    rest = {
        field: sum(_cents(r[field]) for r in others) / 100 for field in ("total", "average", "difference")
    }
    return rows[:_LISTED] + [{"key": _REST[1], "label": "Everything else", "kind": _REST[0], **rest}]


def _unusual(complete: list[dict], average: dict | None, labels: dict) -> list[dict]:
    """For each complete month, how far it is from the average and every row that differs."""
    if len(complete) < 2:
        return []
    return [
        {
            "month": month["month"],
            "money_out": month["money_out"],
            "difference": (_cents(month["money_out"]) - _cents(average["money_out"])) / 100,
            "rows": _moves(month, average, labels),
        }
        for month in complete
    ]


def _findings(
    categories: list[dict], unusual: list[dict], average: dict | None, recurring: list[dict]
) -> list[dict]:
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
                    "average": average["money_out"], "difference": month["difference"],
                    # The month is above average, so these are rows that went up too.
                    "rows": [r for r in month["rows"] if r["difference"] > 0][:2],
                })
                break
    committed = [i for i in recurring if i["spending"] and i["yearly"] is not None]
    if committed:
        monthly = sum(_cents(i["amount"]) for i in committed)
        findings.append({
            "type": "recurring_total", "monthly": monthly / 100, "yearly": monthly * 12 / 100,
            "count": len(committed),
        })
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
    spans = statement_spans(conn, account_id)
    offsets, _settled = spend_offsets(conn)
    today = clock.today()
    lookback = [
        _month(conn, m, account_id, offsets, paid, spans, today)
        for m in _calendar_months(latest, _LOOKBACK)
        if m >= min(paid)
    ]
    window = lookback[-months:]
    complete = [m for m in window if m["status"] == "complete"]
    year = [m for m in lookback if m["status"] == "complete"]
    labels = {(r["kind"], r["key"]): r["label"] for m in lookback for r in m["rows"]}

    average = _average(complete, labels)
    categories = _category_trends(window, year, average, labels)
    start, end = month_bounds(window[0]["month"])[0], month_bounds(latest)[1]
    for item in categories:
        names = (item["key"],) if item["kind"] == "category" else EXTRA_ROWS[item["key"]]
        item["payees"] = [
            {"label": p["name"], "keys": p["keys"], "count": p["count"], "total": p["total"]}
            for p in top_merchants(conn, start, end, account_id, categories=names, limit=_LISTED)
        ]

    newest = conn.execute(f"SELECT MAX(t.txn_date) FROM transactions t WHERE 1 = 1{scope}", scope_params).fetchone()[0]
    recurring = []
    for item in recurring_charges(conn, newest, account_id, latest):
        # Money Map says what each costs, to the cent: the last charge, not the rounded one.
        charged = item.pop("last_amount")
        recurring.append({
            **item,
            "amount": charged,
            "yearly": round(charged * 12, 2) if item["active"] and item["cadence"] == "monthly" else None,
            # An investment is a commitment but not spending, so no total of spending takes it.
            "spending": item["category"] not in OUT_EXCLUDED_CATEGORIES,
        })
    recurring.sort(key=lambda i: -i["amount"])
    unusual = _unusual(complete, average, labels)
    return {
        "months": window,
        "average": average,
        "categories": categories,
        "unusual": [{**month, "rows": _with_rest(month["rows"])} for month in unusual],
        "recurring": recurring,
        "frequent": [
            {"label": p["name"], "keys": p["keys"], "count": p["count"], "total": p["total"]}
            for p in top_merchants(conn, start, end, account_id, by="count")
        ],
        "findings": _findings(categories, unusual, average, recurring),
        "enough": {"complete": len(year), "compare": len(year) >= 2, "trends": len(year) >= 3},
    }
