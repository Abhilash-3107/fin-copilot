"""What Money Map shows over time: the months of a window side by side.

A month's figures are those of db/queries/insights over that month: the verdict, the
category rows and the reconciling rows, so they equal what summarize_insights says of it
and the rows add up to its Out. What is worked out here, on top of those:

- The window is the calendar months that end at the latest month with payments (of the
  account in view), none before the first. A month is `missing` (no payments and no
  statement), `complete` (over, and every account with a statement touching it has
  statements reaching from its first day to its last) or `partial`. Averages, changes and
  findings read complete months only, and a partial month that is over says which accounts
  fall `short` of it.
- Averages are rounded to the cent, and the average rows are rounded so that they add
  up to the average Out exactly.
- The lookback is the last twelve months, whatever the window. `enough` counts its
  complete months. So what has changed is the same in both windows.
- Only months with statements from the same accounts are compared, or an account added
  lately would read as a habit. The complete months of the lookback that have the accounts
  of the latest one are cut in two (`compared`): the last three against the ones before, or,
  with three or two, the latest against the others. `moved` measures the change against
  their average month; a change is `sustained` when each recent month is on the same side
  of the earlier average, and only such a one is said to have gone up. One that is not
  names the month that stood out among all the window's complete months, the ones drawn.
  No change is said (`unsaid`) of the No category row, nor of a row whose change the
  opposite move of that row could make up: all but the part too small to count.
  When a complete month is left out for its accounts, `accounts_changed` says which.
- A month is `unusual` against the complete months of the window that have its accounts,
  itself among them, and only when there are two others. Its rows add up to its difference
  from their average: the five largest and one `rest` row for the others.
- Payees are merged within each list by itself (insights.top_merchants).
- Every finding is a plain rule and carries its numbers. No sentences: the page words them.
"""
from __future__ import annotations

import sqlite3
from datetime import date

from finance_copilot import clock
from finance_copilot.db.queries.accounts import account_labels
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
from finance_copilot.db.queries.payee import payee_groups

_LOOKBACK = 12  # months `earlier` reaches back, and the longest window
_RECENT = 3
_VISITS = 3  # payments that make a payee a place gone to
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


def month_status(month: str, paid: set, spans: dict, today: date) -> tuple[str, dict]:
    """(status, short) of a month: `missing`, `complete` or `partial` (module docstring), and
    what each account covers that does not cover the whole of a month that is over."""
    first, last = month_bounds(month)
    # What each account's statements cover of the month.
    covered = {a: ranges for a, items in spans.items() if (ranges := covered_ranges(items, first, last))}
    if month not in paid and not covered:
        return "missing", {}
    short = {a: ranges for a, ranges in covered.items() if ranges != [(first, last)]}
    over = date.fromisoformat(last) < today
    # A month still running is partial for that reason alone.
    return "complete" if over and covered and not short else "partial", short if over else {}


def _month(
    conn: sqlite3.Connection, month: str, account_id: str | None, offsets: dict, paid: set, spans: dict, today: date
) -> dict:
    first, last = month_bounds(month)
    status, short = month_status(month, paid, spans, today)
    if status == "missing":
        return {
            "month": month, "status": "missing", "money_in": 0.0, "money_out": 0.0, "invested": 0.0, "rows": [],
            "short": [],
        }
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
    return {
        "month": month,
        "status": status,
        "short": [{"account": a, "from": ranges[0][0], "through": ranges[-1][1]} for a, ranges in short.items()],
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


def _split(comparable: list[dict]) -> tuple[list[dict], list[dict]] | None:
    """The months a change is measured over, and those it is measured against."""
    if len(comparable) < 2:
        return None
    recent = _RECENT if len(comparable) > _RECENT else 1
    return comparable[-recent:], comparable[:-recent]


def _unexplained_move(comparable: list[dict]) -> int:
    """By how many cents the No category row moved, latest months against earlier."""
    split = _split(comparable)
    if not split:
        return 0
    recent, earlier = (
        _mean(_row_totals(months).get(("category", UNCATEGORIZED), 0), len(months)) for months in split
    )
    return recent - earlier


def _category_trends(
    window: list[dict], comparable: list[dict], average: dict | None, labels: dict
) -> list[dict]:
    """Each kind of spending with its window average and what changed lately. `comparable`
    is the complete months of the last twelve that may be set against each other."""
    # Two months are shown side by side, which needs no figure of a change.
    recent_months, earlier_months = _split(comparable) if len(comparable) > 2 else ([], [])
    averages = {(r["kind"], r["key"]): r["total"] for r in average["rows"]} if average else {}
    keys = set(_row_totals(window)) | set(_row_totals(comparable))
    keys.discard(_PAID_BACK)
    recent_totals, earlier_totals = _row_totals(recent_months), _row_totals(earlier_months)
    # The months the chart draws whole, so that what is called highest is highest there.
    drawn = [(m["month"], _row_totals([m])) for m in window if m["status"] == "complete"]
    by_month = [(m["month"], _row_totals([m])) for m in recent_months]
    usual_out = _mean(sum(_cents(m["money_out"]) for m in comparable), len(comparable)) if comparable else 0

    unnamed = _unexplained_move(comparable)
    both = _split(comparable)  # two months too: the page sets those side by side itself
    items = []
    for kind, key in keys:
        item = {
            "key": key, "label": labels[kind, key], "kind": kind,
            "average": averages.get((kind, key), 0.0) if average else None,
            "recent": None, "earlier": None, "change": None, "moved": None,
            "sustained": None, "stood_out": None, "unsaid": False,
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
            if change and len(by_month) > 1:  # one month cannot be said to last
                side = 1 if change > 0 else -1
                values = [(month, totals.get((kind, key), 0)) for month, totals in by_month]
                item["sustained"] = all((value - earlier) * side > 0 for _, value in values)
                if not item["sustained"]:
                    seen = [(month, totals.get((kind, key), 0)) for month, totals in drawn] or values
                    month, value = max(seen, key=lambda pair: pair[1] * side)
                    item["stood_out"] = {"month": month, "total": value / 100}
        # A change is not said of the No category row, nor where the opposite move of that
        # row could make up enough of it: labelling, not spending, may be what changed.
        if key == UNCATEGORIZED:
            item["unsaid"] = True
        elif both and unnamed:
            recent, earlier = (_mean(_row_totals(months).get((kind, key), 0), len(months)) for months in both)
            change, threshold = recent - earlier, max(abs(earlier) // 10, usual_out // 100)
            needed = abs(change) - threshold if abs(change) > threshold else abs(change)
            item["unsaid"] = change * unnamed < 0 and abs(unnamed) >= needed
        if item["unsaid"]:
            item.update(moved=None, sustained=None, stood_out=None)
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


def _unusual(complete: list[dict], accounts: dict, labels: dict) -> list[dict]:
    """For each complete month with two others of the same accounts, how far it is from
    their average and every row that differs."""
    found = []
    for month in complete:
        alike = [m for m in complete if accounts[m["month"]] == accounts[month["month"]]]
        if len(alike) < 3:
            continue
        average = _average(alike, labels)
        found.append({
            "month": month["month"],
            "money_out": month["money_out"],
            "average": average["money_out"],
            "difference": (_cents(month["money_out"]) - _cents(average["money_out"])) / 100,
            "rows": _moves(month, average, labels),
        })
    return found


def _reasons(rows: list[dict]) -> list[dict]:
    """The one or two rows a month above average is put down to: those that went up and
    have money spent in them. None when it is refunds that moved most, as they are no kind
    of spending."""
    up = [r for r in rows if r["difference"] > 0]
    if up and up[0]["kind"] == _PAID_BACK[0] and up[0]["key"] == _PAID_BACK[1]:
        return []
    return [r for r in up if r["total"] > 0 and r["key"] != _PAID_BACK[1]][:2]


def _accounts_changed(year: list[dict], accounts: dict, spans: dict, names: dict) -> dict:
    """The month from which the latest complete month's accounts hold, and how they differ
    from those of the complete month before it. An account `added` had no statement before
    then (and is given the month of its first), one `returned` did; one `without` has none
    since, one that was `missed` then has some again."""
    current = accounts[year[-1]["month"]]
    since = year[-1]
    for month in reversed(year):
        before = accounts[month["month"]]
        if before != current:
            break
        since = month
    else:
        raise ValueError("every month has the same accounts")

    def named(ids) -> list[str]:
        return sorted(names.get(i, "") for i in ids if i in names)

    first = {a: min(s["start"] for s in items)[:7] for a, items in spans.items()}
    added = {a for a in current - before if first[a] > month["month"]}
    missed = {a for a in before - current if any(s["end"] >= f"{since['month']}-01" for s in spans[a])}
    return {
        "month": since["month"],
        "added": sorted(
            ({"name": names[a], "month": first[a]} for a in added if a in names), key=lambda i: i["name"]
        ),
        "returned": named(current - before - added),
        "without": named(before - current - missed),
        "missed": named(missed),
    }


def _places(payees: list[dict], recurring: list[dict]) -> list[dict]:
    """The payees gone to, without those that are a repeating charge: paid no more than one
    and a half times as often as the charge repeats."""
    repeats: dict[str, int] = {}
    for item in recurring:
        for key in item["keys"]:
            repeats[key.upper()] = repeats.get(key.upper(), 0) + item["months_seen"]
    kept = []
    for payee in payees:
        times = sum(repeats.get(key.upper(), 0) for key in payee["keys"])
        if not times or payee["count"] * 2 > times * 3:
            kept.append(payee)
    return kept


def _findings(categories: list[dict], unusual: list[dict], recurring: list[dict]) -> list[dict]:
    findings = []
    rising = [
        c for c in categories
        if c["moved"] and c["sustained"] and c["change"] > 0 and c["kind"] == "category" and c["key"] != UNCATEGORIZED
    ]
    if rising:
        top = max(rising, key=lambda c: c["change"])
        findings.append({"type": "rising", **{k: top[k] for k in ("key", "label", "recent", "earlier", "change")}})
    for month in reversed(unusual):
        if month["average"] > 0 and _cents(month["money_out"]) * 10 >= _cents(month["average"]) * 11:
            findings.append({
                "type": "unusual_month", "month": month["month"], "money_out": month["money_out"],
                "average": month["average"], "difference": month["difference"],
                "rows": _reasons(month["rows"]),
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
            "history": 0, "compared": None, "accounts_changed": None,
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
    accounts = {
        m["month"]: frozenset(a for a, items in spans.items() if covered_ranges(items, *month_bounds(m["month"])))
        for m in lookback
    }
    comparable = [m for m in year if accounts[m["month"]] == accounts[year[-1]["month"]]]
    split = _split(comparable)

    called = account_labels(conn)
    for m in lookback:
        m["short"] = [{"name": called.get(x["account"], "One account"), "from": x["from"], "through": x["through"]}
                      for x in m["short"]]

    groups = payee_groups(conn)
    average = _average(complete, labels)
    categories = _category_trends(window, comparable, average, labels)
    start, end = month_bounds(window[0]["month"])[0], month_bounds(latest)[1]
    for item in categories:
        names = (item["key"],) if item["kind"] == "category" else EXTRA_ROWS[item["key"]]
        item["payees"] = [
            {"label": p["name"], "keys": p["keys"], "count": p["count"], "total": p["total"]}
            for p in top_merchants(conn, start, end, account_id, categories=names, limit=_LISTED, groups=groups)
        ]

    newest = conn.execute(f"SELECT MAX(t.txn_date) FROM transactions t WHERE 1 = 1{scope}", scope_params).fetchone()[0]
    charges = recurring_charges(conn, newest, account_id, latest, groups)
    recurring = [
        {
            **item,
            "yearly": round(item["amount"] * 12, 2) if item["active"] and item["cadence"] == "monthly" else None,
            # An investment is a commitment but not spending, so no total of spending takes it.
            "spending": item["category"] not in OUT_EXCLUDED_CATEGORIES,
        }
        for item in charges
    ]
    unusual = _unusual(complete, accounts, labels)
    # Places gone to: not somewhere been once or twice, and one alone makes no list.
    places = [
        p for p in _places(top_merchants(conn, start, end, account_id, by="count", limit=50, groups=groups), charges)
        if p["count"] >= _VISITS
    ][:10]
    return {
        "months": window,
        "average": average,
        "categories": categories,
        "unusual": [{**month, "rows": _with_rest(month["rows"])} for month in unusual],
        "recurring": recurring,
        "frequent": [
            {"label": p["name"], "keys": p["keys"], "count": p["count"], "total": p["total"]}
            for p in (places if len(places) > 1 else [])
        ],
        "findings": _findings(categories, unusual, recurring),
        "enough": {"complete": len(year), "compare": len(year) >= 2, "trends": len(year) >= 3},
        "history": len(lookback),
        "compared": split and {
            "recent": [m["month"] for m in split[0]], "earlier": [m["month"] for m in split[1]],
        },
        # The accounts that keep a complete month out of the comparison.
        "accounts_changed": (
            _accounts_changed(year, accounts, spans, called) if len(comparable) < len(year) else None
        ),
    }
