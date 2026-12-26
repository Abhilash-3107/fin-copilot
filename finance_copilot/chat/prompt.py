"""What the assistant is told before the conversation starts."""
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


def clean_name(name: str) -> str:
    """A name the person or a bank wrote, as the app shows one (actions/registry.py), and
    with nothing that could write a chat template's markers."""
    return clean_text(str(name).replace("<", "").replace(">", ""), _MAX_NAME)


def system_prompt(
    conn: sqlite3.Connection, today: date, hide: Callable[[str], str] = str, *, answers_only: bool = False,
) -> str:
    """`hide` is given each name the person or a bank wrote, as it is put in."""
    def named(name: str) -> str:
        return hide(clean_name(name))

    parts = [_INTRO.format(today=today.isoformat())]
    months = payment_months(conn)
    if not months:
        parts.append("There are no transactions yet.")
    else:
        parts.append(f"Transactions run from month {months[0]} to {months[-1]}.")
        spans = statement_spans(conn)
        lines = []
        for account in list_accounts(conn):
            mine = spans.get(account["id"])
            days = f", statements {min(s['start'] for s in mine)} to {max(s['end'] for s in mine)}" if mine else ""
            lines.append(f"- {named(account['account_label'])} (id {account['id']}){days}")
        parts.append("Accounts:\n" + "\n".join(lines))
    tree = get_category_tree(conn)
    lines = []
    for top in (c for c in tree if c["parent_id"] is None):
        below = ", ".join(named(c["name"]) for c in tree if c["parent_id"] == top["id"])
        lines.append(f"- {named(top['name'])}" + (f": {below}" if below else ""))
    parts.append("Categories and their subcategories:\n" + "\n".join(lines))
    parts.append(f"{CONDUCT} {_ALSO}" + (f" {_ONLY_ANSWERS}" if answers_only else ""))
    return "\n\n".join(parts)
