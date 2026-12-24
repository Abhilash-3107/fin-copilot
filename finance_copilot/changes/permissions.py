"""Standing permissions: "always allow" one kind of change, for one front door.

A permission names an action and an origin (and a conversation, or none for good). It never
covers more than the action says it may (`always`, tier "change") and only a proposal that
touches at most one payee and at most one other thing: a person, a group, a rule, a category
or an account. Both are counted from the rows the proposal recorded, never from what the
caller says, and both are checked when a permission is given and each time it is used.
"""
from __future__ import annotations

import sqlite3

import ulid

from finance_copilot.actions import ActionError, get_action
from finance_copilot.actions.registry import Action
from finance_copilot.changes.recorder import read_row
from finance_copilot.changes.replacing import ledger_write
from finance_copilot.changes.rules import CLOCK_COLUMNS
from finance_copilot.changes.store import PAIRED, Entry
from finance_copilot.db.queries.common import parse_string_list
from finance_copilot.db.queries.people import matched_transaction_ids
from finance_copilot.db.queries.user_rules import matching_ids

# What a label is filed under. Its words (merchant, tags) name no other thing.
_CATEGORY = ("category", "category_id", "subcategory", "subcategory_id")
# Tables whose row is one thing of its own.
_THINGS = {
    "people": "person", "transaction_groups": "group", "user_rules": "rule", "review_policies": "policy",
    "categories": "category", "accounts": "account",
}


def origin_of(actor: str) -> str:
    """"mcp", "chat" or "ui"."""
    return "mcp" if actor.startswith("mcp:") else actor


def fits(conn: sqlite3.Connection, name: str, entries: list[Entry]) -> bool:
    """May a standing permission cover `name` doing exactly this?"""
    try:
        found = get_action(name)
    except ActionError:
        return False
    return found.effect == "write" and _allowable(found) and _narrow(conn, entries)


def _allowable(found: Action) -> bool:
    return found.always and found.tier == "change" and not found.outside


def _narrow(conn: sqlite3.Connection, entries: list[Entry]) -> bool:
    """At most one payee and at most one other thing. A row of a table not thought about
    here answers no."""
    payees: set[str] = set()
    things: set[tuple] = set()
    transactions: set[str] = set()
    people: set[str] = set()  # ids and names on group members
    known: set[str] = set()  # the names of people this change renames or removes
    for entry in entries:
        table, before, after = entry.table, entry.before, entry.full_after
        row = after if after is not None else before
        if table == "feedback_stats" or entry.name_only:  # counters; a name following its id
            continue
        if table in ("transactions", "annotations", "transaction_group_members", *PAIRED):
            transactions.update(entry.transaction_ids())
        if table == "transactions" or table in PAIRED:
            continue
        if table == "annotations":
            columns = set(entry.after or before) - CLOCK_COLUMNS if before is not None else set(row)
            if columns.intersection(_CATEGORY):
                things.add(("category", row["category"], row["subcategory"]))
        elif table == "transaction_group_members":
            things.add(("group", row["group_id"]))
            was = set(parse_string_list((before or {}).get("people")))
            now = set(parse_string_list((after or {}).get("people")))
            people |= was ^ now
        elif table in ("payee_names", "learned_rule_suppressions"):
            payees.add(entry.key["counterparty_key"])
        elif table in _THINGS:
            things.add((_THINGS[table], entry.key["id"]))
            if table == "people" and before is not None:
                known.add(before["name"])
            if table in ("user_rules", "people"):
                # Match text: everything it sorted and will sort, closed months and all.
                for text in {_match_text(table, r) for r in (before, after) if r is not None} - {""}:
                    matched = matching_ids(conn, text, closed_too=True) if table == "user_rules" \
                        else matched_transaction_ids(conn, text)
                    if not matched:
                        return False  # nothing shows it is about one payee
                    transactions.update(matched)
        else:
            return False
    things |= {("person", tag) for tag in people - known}
    for tid in transactions:
        row = read_row(conn, "transactions", {"id": tid})
        payees.add((row or {}).get("counterparty_key") or tid)
    return len(payees) <= 1 and len(things) <= 1


def _match_text(table: str, row: dict) -> str:
    return row["pattern"] if table == "user_rules" else (row.get("upi") or "").strip()


def _granted(conn, name: str, origin: str, conversation_id: str | None) -> list[str]:
    return [r[0] for r in conn.execute(
        "SELECT id FROM assistant_permissions WHERE action = ? AND origin = ? "
        "AND (conversation_id IS NULL OR conversation_id = ?)", (name, origin, conversation_id))]


def covers(
    conn: sqlite3.Connection, name: str, origin: str, conversation_id: str | None, entries: list[Entry]
) -> bool:
    """Has the person allowed this? Marks the permission used, so call it inside a write
    transaction."""
    granted = _granted(conn, name, origin, conversation_id)
    if not granted or not fits(conn, name, entries):
        return False
    conn.execute("UPDATE assistant_permissions SET last_used_at = datetime('now') WHERE id = ?", (granted[0],))
    return True


def refusal(name: str, origin: str, conversation_id: str | None, remember: str) -> str | None:
    """Why `remember` cannot be given for `name` at all, before any row is looked at."""
    if remember not in ("conversation", "always"):
        return "Choose this conversation or always."
    if origin not in ("mcp", "chat"):
        return "Only an assistant's change can be allowed."
    if remember == "conversation" and (origin == "mcp" or not conversation_id):
        return "There is no conversation to allow this for."
    if not _allowable(get_action(name)):
        return "This kind of change asks every time."
    return None


def grant(conn: sqlite3.Connection, name: str, origin: str, conversation_id: str | None) -> None:
    """Caller commits. Whether it may be given is checked by the caller (decide)."""
    conn.execute(
        "INSERT OR IGNORE INTO assistant_permissions (id, action, origin, conversation_id) VALUES (?, ?, ?, ?)",
        (str(ulid.ULID()), name, origin, conversation_id))


def listed(conn: sqlite3.Connection) -> list[dict]:
    """The permissions there are, oldest first: {id, action, summary, origin,
    conversation_id, created_at, last_used_at}."""
    out = []
    for row in conn.execute("SELECT * FROM assistant_permissions ORDER BY created_at, id"):
        try:
            summary = get_action(row["action"]).summary
        except ActionError:
            summary = row["action"]
        out.append({**dict(row), "summary": summary})
    return out


def revoke(conn: sqlite3.Connection, permission_id: str) -> bool:
    """Commits. False when there is no such permission."""
    with ledger_write():
        found = conn.execute("DELETE FROM assistant_permissions WHERE id = ?", (permission_id,)).rowcount
        conn.commit()
    return found > 0


def revoke_all(conn: sqlite3.Connection) -> int:
    """Commits. How many were taken away."""
    with ledger_write():
        found = conn.execute("DELETE FROM assistant_permissions").rowcount
        conn.commit()
    return found
