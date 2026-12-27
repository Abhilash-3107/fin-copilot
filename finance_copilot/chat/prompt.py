"""What the assistant is told: before the conversation starts, and when the ledger has
changed since.

The start is kept as facts (plain values) with the conversation and written out each time,
so that it reads the same on every call and hidden amounts stay hidden.
"""
from __future__ import annotations

import sqlite3
from collections.abc import Callable
from datetime import date

from finance_copilot.actions.registry import clean_text
from finance_copilot.assistant.conduct import CONDUCT
from finance_copilot.db.queries.accounts import list_accounts
from finance_copilot.db.queries.categories import get_category_tree
from finance_copilot.db.queries.coverage import statement_spans
from finance_copilot.db.queries.transactions import payment_months
from finance_copilot.prompts import load

_MAX_NAME = 60

# What the chat adds to the conduct every assistant is told.
_INTRO = load("chat_intro")
_ALSO = load("chat_rules")
_ONLY_ANSWERS = load("chat_only_answers")
_CHANGES_ALLOWED = load("chat_changes_allowed")
_NOTE = load("chat_note")


def clean_name(name: str) -> str:
    """A name the person or a bank wrote, as the app shows one (actions/registry.py), and
    with nothing that could write a chat template's markers."""
    return clean_text(str(name).replace("<", "").replace(">", ""), _MAX_NAME)


def facts(conn: sqlite3.Connection, today: date, *, answers_only: bool = False) -> dict:
    """What of the ledger and of the conversation the model is told, as JSON values."""
    months = payment_months(conn)
    spans = statement_spans(conn) if months else {}
    accounts = []
    for account in list_accounts(conn) if months else ():
        mine = spans.get(account["id"])
        accounts.append({"id": account["id"], "label": clean_name(account["account_label"]),
                         "from": min(str(s["start"]) for s in mine) if mine else None,
                         "to": max(str(s["end"]) for s in mine) if mine else None})
    tree = get_category_tree(conn)
    categories = [
        [clean_name(top["name"]), [clean_name(c["name"]) for c in tree if c["parent_id"] == top["id"]]]
        for top in tree if top["parent_id"] is None]
    return {"today": today.isoformat(), "months": [months[0], months[-1]] if months else None,
            "accounts": accounts, "categories": categories, "answers_only": answers_only}


def _account(account: dict, hide: Callable[[str], str]) -> str:
    days = f", statements {account['from']} to {account['to']}" if account["from"] else ""
    return f"- {hide(account['label'])} (id {account['id']}){days}"


def system_text(start: dict, hide: Callable[[str], str] = str) -> str:
    """The system message for a conversation that started with `start`. `hide` is given
    each name the person or a bank wrote, as it is put in."""
    parts = [_INTRO.format(today=start["today"])]
    if not start["months"]:
        parts.append("There are no transactions yet.")
    else:
        parts.append(f"Transactions run from month {start['months'][0]} to {start['months'][1]}.")
        parts.append("Accounts:\n" + "\n".join(_account(a, hide) for a in start["accounts"]))
    lines = []
    for top, below in start["categories"]:
        under = ", ".join(hide(name) for name in below)
        lines.append(f"- {hide(top)}" + (f": {under}" if under else ""))
    parts.append("Categories and their subcategories:\n" + "\n".join(lines))
    parts.append(f"{CONDUCT} {_ALSO}")
    return "\n\n".join(parts)


def system_prompt(conn: sqlite3.Connection, today: date, hide: Callable[[str], str] = str) -> str:
    return system_text(facts(conn, today), hide)


def _categories(found: dict) -> dict[tuple[str, str | None], None]:
    """Every category, and every (category, subcategory), in the order listed."""
    return dict.fromkeys([(top, below) for top, subs in found["categories"] for below in (None, *subs)])


def note(before: dict, now: dict, hide: Callable[[str], str] = str) -> str:
    """What the model is told in front of a question when `now` differs from what it was
    told `before`; empty when nothing does."""
    said = []
    if now["today"] != before["today"]:
        said.append(f"Today is now {now['today']}.")
    if now["months"] != before["months"]:
        said.append(f"Transactions now run from month {now['months'][0]} to {now['months'][1]}."
                    if now["months"] else "There are no transactions now.")
    if now["accounts"] != before["accounts"]:
        said.append("The accounts are now:\n" + "\n".join(_account(a, hide) for a in now["accounts"]))
    old, new = _categories(before), _categories(now)
    for (top, below), words in [(k, "New") for k in new if k not in old] + [
            (k, "No longer a") for k in old if k not in new]:
        what = f"subcategory of {hide(top)}: {hide(below)}" if below else f"category: {hide(top)}"
        said.append(f"{words} {what}.")
    if now["answers_only"] != before["answers_only"]:
        said.append(_ONLY_ANSWERS if now["answers_only"] else _CHANGES_ALLOWED)
    if not said:
        return ""
    return "\n".join([_NOTE, *(f"- {line}" for line in said)]) + "\n\nThe person's message:\n"
