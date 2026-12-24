"""Standing permissions: "always allow" one kind of change to one thing, for one front door.

A permission names an action, an origin (and a conversation, or none for good) and its
subjects: the one payee and at most one other thing (a person, a group, a rule, a category
or an account) that the approved change was about. It covers a later change of that kind to
the same subjects, whatever the new value, and nothing else. The subjects are read from the
rows a proposal recorded, never from what the caller says, and they are kept by id: a payee
by its key from the bank's line, so no name can carry a permission to another payee. When a
payee's key or a thing is gone, the permission covers nothing.
"""
from __future__ import annotations

import json
import sqlite3

import ulid

from finance_copilot.actions import ActionError, get_action
from finance_copilot.actions.registry import Action, in_summary
from finance_copilot.changes.recorder import read_row
from finance_copilot.changes.replacing import ledger_write
from finance_copilot.changes.rules import CLOCK_COLUMNS
from finance_copilot.changes.store import PAIRED, Entry
from finance_copilot.db.queries.accounts import account_labels
from finance_copilot.db.queries.common import parse_string_list
from finance_copilot.db.queries.payee import payee_labels
from finance_copilot.db.queries.people import matched_transaction_ids
from finance_copilot.db.queries.user_rules import matching_ids

Subjects = frozenset[tuple[str, str]]  # (kind, id)

# What a label is filed under. Its words (merchant, tags) name no other thing.
_CATEGORY = ("category", "category_id", "subcategory", "subcategory_id")
# Tables whose row is one thing of its own.
_THINGS = {
    "people": "person", "transaction_groups": "group", "user_rules": "rule",
    "categories": "category", "accounts": "account",
}


def origin_of(actor: str) -> str:
    """"mcp", "chat" or "ui"."""
    return "mcp" if actor.startswith("mcp:") else actor


def subjects_of(conn: sqlite3.Connection, name: str, entries: list[Entry]) -> Subjects | None:
    """What a standing permission for `name` doing exactly this would be for. None when
    there can be none."""
    try:
        found = get_action(name)
    except ActionError:
        return None
    if found.effect != "write" or not _allowable(found):
        return None
    return _subjects(conn, entries)


def _allowable(found: Action) -> bool:
    return found.always and found.tier == "change" and not found.outside


def _subjects(conn: sqlite3.Connection, entries: list[Entry]) -> Subjects | None:
    """At most one payee and at most one other thing, and at least one of them. A row of a
    table not thought about here answers None. So does a thing that is made or deleted:
    there is no later change to it."""
    payees: set[str] = set()
    things: set[tuple[str, str]] = set()
    labels: set[tuple] = set()  # the new value of a label: counted, but not what it is about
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
                labels.add((row["category"], row["subcategory"]))
        elif table == "transaction_group_members":
            things.add(("group", row["group_id"]))
            was = set(parse_string_list((before or {}).get("people")))
            now = set(parse_string_list((after or {}).get("people")))
            people |= was ^ now
        elif table in ("payee_names", "learned_rule_suppressions"):
            payees.add(entry.key["counterparty_key"])
        elif table in _THINGS:
            if before is None or after is None:
                return None
            things.add((_THINGS[table], entry.key["id"]))
            if table == "people":
                known.add(before["name"])
            if table in ("user_rules", "people"):
                # Match text: everything it sorted and will sort, closed months and all.
                for text in {_match_text(table, r) for r in (before, after)} - {""}:
                    matched = matching_ids(conn, text, closed_too=True) if table == "user_rules" \
                        else matched_transaction_ids(conn, text)
                    if not matched:
                        return None  # nothing shows it is about one payee
                    transactions.update(matched)
        else:
            return None
    things |= {("person", tag) for tag in people - known}
    for tid in transactions:
        row = read_row(conn, "transactions", {"id": tid})
        key = (row or {}).get("counterparty_key")
        if not key:
            return None  # nothing to know the payee by the next time
        payees.add(key)
    if len(payees) > 1 or len(things) + len(labels) > 1:
        return None
    return frozenset({("payee", key) for key in payees} | things) or None


def _match_text(table: str, row: dict) -> str:
    return row["pattern"] if table == "user_rules" else (row.get("upi") or "").strip()


def _stored(subjects: Subjects) -> str:
    return json.dumps(sorted(subjects), ensure_ascii=False)


def _read(stored: str) -> Subjects:
    return frozenset((kind, key) for kind, key in json.loads(stored))


def covers_words(conn: sqlite3.Connection, subjects: Subjects) -> str:
    """The subjects as they are called today: "Uber", "Uber in the group Goa". A rule or a
    person stands for the payee it matches."""
    of = dict(subjects)
    payee = None
    if "payee" in of:
        payee = in_summary(payee_labels(conn, [of["payee"]]).get(of["payee"])) or "a payee that is no longer here"
    thing = next((_thing_words(conn, kind, key) for kind, key in subjects if kind != "payee"), None)
    if thing is None:
        return payee
    if payee is None or "rule" in of or "person" in of:
        return thing
    return f"{payee} in {thing}"


def _thing_words(conn: sqlite3.Connection, kind: str, key: str) -> str:
    table = next(table for table, what in _THINGS.items() if what == kind)
    row = read_row(conn, table, {"id": key})
    if row is None:
        return f"a deleted {kind}"
    if kind == "person":
        return in_summary(row["name"])
    if kind == "rule":  # one digit can tell two rules apart
        return f"the rule for {in_summary(row['pattern'], mask=False)}"
    if kind == "account":
        return f"the account {in_summary(account_labels(conn).get(key) or row['name'])}"
    if kind == "category" and row["parent_id"]:
        return f"the subcategory {in_summary(row['name'])}"
    return f"the {kind} {in_summary(row['name'])}"


def _granted(
    conn, name: str, origin: str, conversation_id: str | None, subjects: Subjects
) -> list[str]:
    return [r["id"] for r in conn.execute(
        "SELECT id, subjects FROM assistant_permissions WHERE action = ? AND origin = ? "
        "AND (conversation_id IS NULL OR conversation_id = ?)", (name, origin, conversation_id))
        if subjects <= _read(r["subjects"])]


def covers(
    conn: sqlite3.Connection, name: str, origin: str, conversation_id: str | None, entries: list[Entry]
) -> bool:
    """Has the person allowed this? Marks the permission used, so call it inside a write
    transaction."""
    subjects = subjects_of(conn, name, entries)
    granted = _granted(conn, name, origin, conversation_id, subjects) if subjects else []
    if not granted:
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


def grant(
    conn: sqlite3.Connection, name: str, origin: str, conversation_id: str | None, entries: list[Entry]
) -> bool:
    """Allow `name` for what `entries`, the approved change, are about. False when that is
    more than a permission may cover, and then nothing is given. Caller commits."""
    subjects = subjects_of(conn, name, entries)
    if subjects is None:
        return False
    conn.execute(
        "INSERT OR IGNORE INTO assistant_permissions (id, action, origin, conversation_id, subjects) "
        "VALUES (?, ?, ?, ?, ?)", (str(ulid.ULID()), name, origin, conversation_id, _stored(subjects)))
    return True


def listed(conn: sqlite3.Connection) -> list[dict]:
    """The permissions there are, oldest first: {id, action, summary, covers, origin,
    conversation_id, created_at, last_used_at}. `covers` is what it is for, in words."""
    out = []
    for row in conn.execute("SELECT * FROM assistant_permissions ORDER BY created_at, id"):
        try:
            summary = get_action(row["action"]).summary
        except ActionError:
            summary = row["action"]
        item = {**dict(row), "summary": summary}
        out.append({**item, "covers": covers_words(conn, _read(item.pop("subjects")))})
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
