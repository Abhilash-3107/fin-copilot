"""What the screen is given beside an answer's text: its figures, the steps taken in plain
words, and at most one block of rows, always from a stored result."""
from __future__ import annotations

import calendar
import logging
import re

import ulid

from finance_copilot.chat.figures import figures, numbers, unsupported
from finance_copilot.chat.tools import CHANGES
from finance_copilot.db.queries.insights import NON_SPEND_CATEGORIES

logger = logging.getLogger(__name__)

BLOCK_ROWS = 5


# --- figures -----------------------------------------------------------------------------


def money_figures(text: str, results: list) -> list[dict]:
    """The amounts in `text`, counted in UTF-16 units as JavaScript counts, and whether
    any of `results` holds each one."""
    missing = {f.start for f in unsupported(text, results)}
    out = []
    for figure in figures(text):
        if figure.kind == "percent" or (
                figure.kind == "maybe" and not re.search("[,\u20b9]", figure.text) and figure.start not in missing):
            continue  # a bare number that may as well be a count, and a result holds it
        start = len(text[:figure.start].encode("utf-16-le")) // 2
        out.append({"start": start, "end": start + len(figure.text.encode("utf-16-le")) // 2,
                    "found": figure.start not in missing})
    if any(not f["found"] for f in out):
        logger.warning("chat | a figure in an answer is in no result")
    return out


# --- words -------------------------------------------------------------------------------


def _month(written: str) -> str:
    found = re.fullmatch(r"(\d{4})-(\d\d)", written)
    if found and 1 <= int(found[2]) <= 12:
        return f"{calendar.month_name[int(found[2])]} {found[1]}"
    return written[:30]


def _day(written: str) -> str:
    found = re.fullmatch(r"(\d{4})-(\d\d)-(\d\d)", written)
    if found and 1 <= int(found[2]) <= 12:
        return f"{int(found[3])} {calendar.month_name[int(found[2])]} {found[1]}"
    return written[:30]


def _period(period) -> str:
    """A period in words, from arguments or from a result's facts; "" when there is none."""
    if not isinstance(period, dict):
        return ""
    if month := period.get("month"):
        return _month(str(month))
    if year := period.get("financial_year"):
        return f"{year}-{(int(year) + 1) % 100:02d}" if re.fullmatch(r"[0-9]{4}", str(year)) else ""
    start, end = str(period.get("from") or ""), str(period.get("to") or "")
    if start and end:
        first = re.fullmatch(r"([0-9]{4})-(0[1-9]|1[0-2])-01", start)
        if first and end == f"{start[:8]}{calendar.monthrange(int(first[1]), int(first[2]))[1]:02d}":
            return _month(start[:7])
        return f"{_day(start)} to {_day(end)}"
    if start:
        return f"from {_day(start)}"
    return f"up to {_day(end)}" if end else ""


def _asked(arguments) -> tuple[dict, dict]:
    """(arguments, their filter), whatever the model sent."""
    arguments = arguments if isinstance(arguments, dict) else {}
    wanted = arguments.get("filter")
    return arguments, wanted if isinstance(wanted, dict) else {}


def _subject(wanted: dict) -> str:
    for key in ("subcategories", "categories"):
        if isinstance(names := wanted.get(key), list) and names:
            return ", ".join(str(n) for n in names[:3])[:60]
    for key in ("payee", "text"):
        if isinstance(wanted.get(key), str) and wanted[key]:
            return wanted[key][:40]
    return ""


def _period_of(arguments, result: dict | None) -> str:
    arguments, wanted = _asked(arguments)
    facts = (result or {}).get("facts") or {}
    if facts.get("month"):
        return _month(facts["month"])
    return (_period(facts.get("period")) or _period(wanted.get("period")) or _period(arguments.get("period"))
            or (_month(str(arguments["month"])) if arguments.get("month") else ""))


_GROUPED = {"category": "category", "payee": "payee", "month": "month", "account": "account", "person": "person"}


def step_label(name: str, arguments, result: dict | None = None) -> str:
    args, wanted = _asked(arguments)
    period, subject = _period_of(arguments, result), _subject(wanted)
    about = f" for {subject}" if subject else ""
    when = f" in {period}" if period else ""
    if name == "get_overview":
        by_month = ", month by month" if args.get("by_month") else ""
        return f"Looked at {period or 'the latest month'}{by_month}"
    if name == "search_payments":
        return f"Searched your transactions{about}{when}"
    if name == "summarise_payments":
        by = _GROUPED.get(str(args.get("group_by")))
        return f"Added up your transactions{about}{when}" + (f", by {by}" if by else "")
    if name in CHANGES:
        done = (result or {}).get("status")
        return {"applied": "Made a change", "unchanged": "Found nothing to change"}.get(done, "Prepared a change")
    if name == "ask_about_transactions":
        count = (result or {}).get("transactions")
        if not count:
            return "Asked about your transactions"
        return f"Asked about {count} transaction{'' if count == 1 else 's'}"
    if name == "get_month_status":
        return f"Checked how {period or 'the month'} stands"
    return {
        "get_payment": "Opened one transaction",
        "list_recurring": "Looked at what you pay regularly",
        "list_categories": "Looked at your categories",
        "list_accounts": "Looked at your accounts",
        "list_rules": "Looked at your rules",
        "get_sort_queue": "Looked at what is waiting to be checked",
        "list_people": "Looked at your people",
        "get_person": "Looked at one person",
        "list_groups": "Looked at your groups",
        "get_group": "Looked at one group",
    }.get(name, "Looked something up")


# --- blocks ------------------------------------------------------------------------------


def _link(result: dict) -> str | None:
    link = result.get("link")
    return link.removeprefix("#") if link else None


def _is_refund(row: dict) -> bool:
    """A credit that takes something off what was spent, as the overview counts it."""
    if row.get("type") == "refund":
        return True
    category = row.get("category")
    return row["direction"] == "in" and category is not None and (
        row.get("subcategory") == "Refund" or category not in (*NON_SPEND_CATEGORIES, "Uncategorized"))


def _payments(name: str, arguments, result: dict) -> dict:
    facts, rows = result["facts"], result["rows"]
    if name == "get_payment":
        count, total, title = 1, rows[0]["amount"], rows[0]["payee"]
    elif name == "get_group":
        count, total, title = facts["payments"], facts["spent"], facts["name"]
    else:
        count, total = facts["count"], facts["total_out"] or facts["total_in"]
        subject = _subject(_asked(arguments)[1]) or "Transactions"
        title = ", ".join(filter(None, (subject, _period_of(arguments, result))))
    shown = [{"id": r.get("id") or r.get("payment_id"), "date": r["date"], "name": r["payee"],
              "category": r.get("category"), "amount": r["amount"], "direction": r["direction"]}
             for r in rows[:BLOCK_ROWS]]
    # The total is of what went out, refunds not taken off.
    gross = (name == "search_payments" and facts["total_out"]) or name == "get_group"
    return {"kind": "payments", "title": title, "count": count, "total": total,
            "total_note": "before refunds" if gross and any(map(_is_refund, rows)) else None, "rows": shown,
            "more": max(0, count - len(shown)), "link": _link(result)}


def _totals(name: str, arguments, result: dict) -> dict | None:
    facts, rows = result["facts"], result["rows"]
    period = _period_of(arguments, result)
    if name == "summarise_payments":
        side = "total_out" if facts["total_out"] else "total_in"
        made = [(r["name"], r[side], r["count"]) for r in rows]
        by = _GROUPED.get(str(_asked(arguments)[0].get("group_by")), "group")
        subject = _subject(_asked(arguments)[1])
        title = ", ".join(filter(None, (f"{subject or 'Transactions'} by {by}", period)))
    elif name == "get_overview" and "month" in rows[0]:  # by_month
        spent: dict[str, float] = {}
        for row in rows:
            for category, amount in row["categories"]:
                spent[category] = spent.get(category, 0) + amount
        made = [(category, round(amount, 2), None) for category, amount in sorted(spent.items(), key=lambda c: -c[1])]
        title = ", ".join(filter(None, ("Spending by category", period)))
    elif name == "get_overview":
        made = [(r["category"], r["spent"], r["count"]) for r in rows]
        title = ", ".join(filter(None, ("Spending by category", period)))
    elif name == "get_sort_queue":
        made, title = [(r["payee"], r["total"], r["count"]) for r in rows], "Waiting to be checked"
    elif name == "list_people":
        made, title = [(r["name"], r["balance"], r["payments"]) for r in rows], "People"
    elif name == "list_groups":
        made, title = [(r["name"], r["your_share"], r["payments"]) for r in rows], "Groups"
    elif name == "list_accounts":
        made = [(r["name"], r["balance"], sum(s["transactions"] for s in r["statement_files"]))
                for r in rows if r["balance"] is not None]
        title = "Account balances"
    elif name == "list_recurring":  # neither of these two counts transactions
        made = [(r["payee"], r["amount"], None) for r in rows]
        title = ", ".join(filter(None, ("Paid regularly", period)))
    else:  # get_person
        made, title = [(r["group"], r["balance"], None) for r in rows], facts["name"]
    if not made:
        return None
    # By month, `more` counts months left out, and the block is of categories.
    total = len(made) + (0 if "month" in rows[0] else result.get("more", 0))
    shown = [{"name": n, "amount": a, "count": c} for n, a, c in made[:BLOCK_ROWS]]
    return {"kind": "totals", "title": title, "rows": shown, "more": total - len(shown), "link": _link(result)}


_PAYMENTS = ("search_payments", "get_payment", "get_group")
_TOTALS = ("summarise_payments", "get_overview", "get_sort_queue", "list_people", "list_groups", "list_accounts",
           "list_recurring", "get_person")


def _words(text: str) -> str:
    return " ".join(text.replace("*", " ").casefold().split())


def _in_table(block: dict, text: str) -> bool:
    """Whether a table in `text` holds every row of `block`, a line each: its name and its
    amount. A name written another way keeps the block."""
    lines = [line for line in text.split("\n") if line.strip().startswith("|")]
    for row in block["rows"]:
        for i, line in enumerate(lines):
            if _words(row["name"]) in _words(line) and any(n.matches(row["amount"]) for n in numbers(line)):
                del lines[i]
                break
        else:
            return False
    return bool(block["rows"])


def blocks(
    calls: list[tuple[str, object, dict]], figures_shown: list[dict], text: str = "", questions: list[str] = (),
) -> list[dict]:
    """The changes asked for, if any: those made at once, then those that wait; after them
    one block of the questions asked, about `questions` (transaction ids). Otherwise the rows of the last read that has any, unless the answer is only one figure from an
    overview. When `text` holds those rows as a table, the block is its link alone. `calls`
    are this turn's (name, arguments, result) that did not fail."""
    asked = [{"kind": "change", "id": result["change_id"], "at_once": result["status"] == "applied",
              "summary": result["summary"]}
             for name, _, result in calls if name in CHANGES and result["change_id"]]
    asked.sort(key=lambda block: not block["at_once"])  # the screens go on from the last: a decided one
    if questions:
        asked.append({"kind": "questions", "id": str(ulid.ULID()), "transaction_ids": list(dict.fromkeys(questions))})
    if asked:
        return asked
    for name, arguments, result in reversed(calls):
        if name not in _PAYMENTS + _TOTALS or not result.get("rows"):
            continue
        if name == "get_overview" and len(figures_shown) == 1:
            return []
        block = (_payments if name in _PAYMENTS else _totals)(name, arguments, result)
        if block and _in_table(block, text):
            return [{**block, "rows": [], "more": 0, "in_answer": True}] if block["link"] else []
        if block:
            return [block]
    return []
