"""The changes in words: the list, and what one of them did to each row.

Never internals (which stage labelled a transaction, how sure it was, ids of categories)
and never an account number.
"""
from __future__ import annotations

import json
import re
import sqlite3

from finance_copilot.actions import ActionError, get_action
from finance_copilot.actions.registry import FACT_LENGTH, Action, clean_text, in_summary, spelled
from finance_copilot.changes import engine, permissions, restore, store
from finance_copilot.changes.recorder import read_row
from finance_copilot.changes.store import Entry
from finance_copilot.db.queries.accounts import account_label, account_labels, label_for_statement
from finance_copilot.db.queries.app_settings import get_confidence_threshold
from finance_copilot.db.queries.common import parse_string_list
from finance_copilot.db.queries.learned_rules import would_teach
from finance_copilot.db.queries.months import month_label
from finance_copilot.db.queries.payee import with_payee
from finance_copilot.pipeline.sources import (
    MACHINE_SOURCES,
    REVIEWABLE_SOURCES,
    USER_LABEL_SOURCES,
    VERIFIED_SOURCES,
)

DETAIL_ROWS = 100
_LISTED = "('applied', 'reverted')"
_AT = "COALESCE(decided_at, created_at)"

# table -> {column: the word for it}. A column that is not here is not shown.
_FACTS = {
    "transactions": {"display_name": "Name", "user_note": "Note", "review_snoozed_at": "Set aside",
                     "txn_date": "Date", "amount": "Amount"},
    "annotations": {"category": "Category", "subcategory": "Subcategory", "merchant": "Merchant", "tags": "Tags"},
    "transaction_group_members": {"group_id": "Group", "role": "Role", "people": "People", "txn_type": "Type",
                                  "labels": "Labels"},
    "people": {"name": "Name", "upi": "Match", "relationship": "Relationship"},
    "transaction_groups": {"name": "Name", "note": "Note", "labels": "Labels"},
    "payee_names": {"name": "Name"},
    "user_rules": {"pattern": "Pattern", "category_id": "Category", "subcategory_id": "Subcategory",
                   "merchant": "Merchant", "enabled": "On"},
    "review_policies": {"max_amount": "Up to", "category_id": "Category", "subcategory_id": "Subcategory",
                        "enabled": "On"},
    "categories": {"name": "Name"},
    "accounts": {"name": "Name"},
    "statements": {"account_id": "Account"},
}
# What a fact holds, so the page knows what Hide amounts covers: "words" are a name or free
# text, where any digit may be an amount; "text" for the rest (match texts, counts, yes and no).
_KINDS = {"amount": "money", "max_amount": "money", "txn_date": "date"} | dict.fromkeys((
    "display_name", "user_note", "name", "merchant", "tags", "labels", "note", "relationship", "people",
    "category", "subcategory", "category_id", "subcategory_id", "group_id", "account_id", "role", "txn_type"), "words")
# What transactions are recognised by. One digit decides which, so it is shown with all of
# them; a summary, which is kept for a year, still masks.
_EXACT = frozenset({("people", "upi"), ("user_rules", "pattern")})
# Rows whose presence is the fact.
_PRESENCE = {
    "transaction_links": "Linked", "transfer_unpaired": "Kept apart", "month_closes": "Closed",
    "learned_rule_suppressions": "Remembered payee forgotten", "taxonomy_dismissals": "Lookalike dismissed",
}


# A summary says what was done and starts with its verb; while it waits it is read as what
# is asked for. The first word -> the instruction (test_change_words walks the actions).
INSTRUCTIONS = {
    "Added": "Add", "Applied": "Apply", "Brought": "Bring", "Changed": "Change", "Cleared": "Clear",
    "Closed": "Close", "Confirmed": "Confirm", "Deleted": "Delete", "Edited": "Edit", "Forgot": "Forget",
    "Kept": "Keep", "Made": "Make", "Merged": "Merge", "Moved": "Move", "Named": "Name", "Paired": "Pair",
    "Put": "Put", "Removed": "Remove", "Renamed": "Rename", "Reopened": "Reopen", "Set": "Set",
    "Started": "Start", "Switched": "Switch", "Tagged": "Tag", "Took": "Take", "Unpaired": "Unpair",
}

# Tables whose row is a thing of its own, so that making or removing it says it all.
_MADE_OR_GONE = frozenset({
    "transactions", "statements", "accounts", "categories", "people", "transaction_groups", "user_rules",
    "review_policies",
})


def as_request(summary: str) -> str:
    """"Deleted ..." as "Delete ..."; a summary that starts some other way stays as it is."""
    first, space, rest = summary.partition(" ")
    return f"{INSTRUCTIONS.get(first, first)}{space}{rest}"


# The changes whose summary names one rule by its phrase.
_ONE_RULE = frozenset({"create_rule", "update_rule", "delete_rule", "apply_rule"})
# What an id that nothing names any more stood for.
_GONE = {"category_id": "category", "subcategory_id": "subcategory", "group_id": "group", "account_id": "account"}
_ID = re.compile(r"[0-9A-HJKMNP-TV-Z]{26}")


def _whole_request(conn: sqlite3.Connection, row: sqlite3.Row, entries: list[Entry]) -> str:
    """The stored summary as an instruction, with the numbers it masked put back where the
    person has to tell one from another: what a rule matches, and a rename between two
    names that mask alike."""
    request = as_request(row["summary"])
    patterns = []
    for entry in entries:
        was, now = entry.before or {}, entry.full_after or {}
        if entry.table == "user_rules" and row["action"] in _ONE_RULE:
            patterns += [was.get("pattern"), now.get("pattern")]
        old, new = was.get("name"), now.get("name")
        if old and new and old != new and in_summary(old) == in_summary(new) \
                and request.startswith("Rename "):
            return f"Rename {in_summary(old, None, mask=False)} to {in_summary(new, None, mask=False)}"
    rule_id = json.loads(row["input_json"] or "{}").get("rule_id")
    if rule_id and row["action"] in _ONE_RULE:
        patterns.append((read_row(conn, "user_rules", {"id": rule_id}) or {}).get("pattern"))
    for pattern in filter(None, patterns):
        # Only where the summary names the rule: the same digits may stand for something else.
        request = request.replace(
            f"rule for {in_summary(pattern)}", f"rule for {in_summary(pattern, None, mask=False)}", 1)
    return request


def _shown(was, now, exact: bool) -> tuple:
    """Two different values as text that differs too: cleaned as usual; whole when that
    reads the same; and with what the eye cannot see written out when that does too."""
    def clean(value, limit, mask):
        if isinstance(value, list):
            return ", ".join(clean_text(str(v), limit, mask=mask) for v in value) or None
        return clean_text(value, limit, mask=mask) if isinstance(value, str) else value

    def spell(value):
        if isinstance(value, list):
            return ", ".join(f'"{spelled(str(v))}"' for v in value) or None
        return spelled(value) or None if isinstance(value, str) else value

    for limit, mask in ((FACT_LENGTH, not exact), (None, False)):
        a, b = clean(was, limit, mask), clean(now, limit, mask)
        if (a or "") != (b or ""):
            return a, b
    return spell(was), spell(now)


def _who(actor: str) -> str:
    if actor.startswith("mcp:"):
        return clean_text(actor[len("mcp:"):])
    return {"chat": "Assistant", "ui": "You"}.get(actor, actor)


def _item(conn: sqlite3.Connection, record: restore.Record, decided_by: str | None) -> dict:
    return {
        # Who asked, when it was not the person in the interface, and what approved it.
        "asked_by": None if record.actor == "ui" else _who(record.actor),
        "decided_by": decided_by,
        "id": record.id,
        "summary": record.summary,
        "created_at": record.at,
        "status": record.status,
        "transactions": record.transactions,
        "can_undo": restore.can_undo(conn, record),
        "undo_until": restore.undo_until(conn, record),
        "again_others": _again_others(conn, record.id),
        # What an undo could not put back: [{transaction_id, name, why}].
        "left": record.remember.get("left", []) if record.status == "reverted" else [],
    }


def _again_others(conn: sqlite3.Connection, change_id: str) -> int:
    """How many transactions the change altered only because the app decided them again."""
    if conn.execute(
        "SELECT 1 FROM change_log WHERE change_set_id = ? AND followed = 1 LIMIT 1", (change_id,)
    ).fetchone() is None:
        return 0
    own: set[str] = set()
    again: set[str] = set()
    for entry in store.entries_of(conn, change_id):
        (again if entry.followed else own).update(entry.transaction_ids())
    return len(again - own)


def list_changes(conn: sqlite3.Connection, before: str | None = None, limit: int = 50) -> list[dict]:
    """Applied and undone changes, newest first; `before` is the id the page ends at."""
    where, params = f"status IN {_LISTED} AND NOT forgotten", []
    if before is not None:
        where += f" AND ({_AT}, rowid) < (SELECT {_AT}, rowid FROM change_sets WHERE id = ?)"
        params.append(before)
    rows = conn.execute(
        f"SELECT * FROM change_sets WHERE {where} ORDER BY {_AT} DESC, rowid DESC LIMIT ?", [*params, limit])
    return [_item(conn, restore.record_of(r), r["decided_by"]) for r in rows.fetchall()]


def get_change(conn: sqlite3.Connection, change_id: str) -> dict:
    """One change with what it did, or would do, to up to DETAIL_ROWS rows. A waiting one
    whose transactions can be unticked shows them all. Raises ActionError."""
    row = conn.execute("SELECT * FROM change_sets WHERE id = ? AND NOT forgotten", (change_id,)).fetchone()
    if row is None:
        raise ActionError("not_found", "There is no such change.")
    entries = store.entries_of(conn, change_id)
    rows = _rows(conn, entries)
    item = _item(conn, restore.record_of(row), row["decided_by"])
    # Why it did not happen, when it was meant to: stale or failed.
    item["reason"] = None if engine.running(change_id) or row["status"] not in ("stale", "cancelled") else row["error"]
    item["replaced"] = row["status"] == "stale" and "replaced" in json.loads(row["remember_json"] or "{}")
    limit = DETAIL_ROWS
    if row["status"] == "pending":
        item.update(_request(conn, row, entries), undo_until=None)
        limit = len(rows)  # what waits for a yes is shown whole
    return {**item, "rows": rows[:limit], "more": max(len(rows) - limit, 0)}


def _action(name: str) -> Action | None:
    try:
        return get_action(name)
    except ActionError:
        return None


def _request(conn: sqlite3.Connection, row: sqlite3.Row, entries: list[Entry]) -> dict:
    """What a waiting change says about itself, beside what it would write."""
    found = _action(row["action"])
    ids = {tid for e in entries for tid in e.transaction_ids()}
    subjects = permissions.subjects_of(conn, row["action"], entries) \
        if permissions.origin_of(row["actor"]) == "mcp" else None
    return {
        "request": _whole_request(conn, row, entries),
        "teaches": _teaches(conn, entries),
        "relabels": bool(json.loads(row["remember_json"] or "{}").get("relabels")),
        "actor": _who(row["actor"]),
        "origin": permissions.origin_of(row["actor"]),
        "conversation_id": row["conversation_id"],
        "expires_at": row["expires_at"],
        "tier": found.tier if found else None,
        # The kind of change, in the action's words. Always allow would cover it for `always_covers`.
        "kind": found.summary if found else None,
        "consequence": row["consequence"],
        "can_always": subjects is not None,
        "always_covers": permissions.covers_words(conn, subjects) if subjects else None,
        "can_leave_out": bool(found and found.can_leave_out and _parts(entries, ids) > 1),
    }


def _teaches(conn: sqlite3.Connection, entries: list[Entry]) -> dict | None:
    """{payee, category} when a yes means that later transactions like these, with their one
    payee, go to the category without asking. None when it teaches nothing new to say: several
    payees or categories, an answer that others dispute, or one that a rule settles first."""
    answers = [e.full_after for e in entries if e.table == "annotations" and e.after is not None]
    answers = [a for a in answers if a["source"] in VERIFIED_SOURCES and not a["no_teach"]]
    if len({a["category"] for a in answers}) != 1:
        return None
    ids = [a["transaction_id"] for a in answers]
    rows = [dict(r) for r in conn.execute(
        "SELECT * FROM transactions WHERE id IN (SELECT value FROM json_each(?))", (json.dumps(ids),))]
    if len({(r["counterparty_key"], r["debit_credit"]) for r in rows}) != 1 or not all(
            would_teach(conn, a["transaction_id"], a["category"], a["subcategory"]) for a in answers):
        return None
    return {"payee": clean_text(with_payee(conn, rows[:1])[0]["payee_all"]), "category": answers[0]["category"]}


def _parts(entries: list[Entry], ids: set[str]) -> int:
    """In how many parts the transactions can be left out."""
    together = store.tied(entries)
    return len(together) + len(ids - set().union(*together))


def waiting(
    conn: sqlite3.Connection, origin: str | None = None, conversation_id: str | None = None
) -> list[dict]:
    """The changes waiting for the person, oldest first. Reads only."""
    found = []
    for row in conn.execute(
        "SELECT * FROM change_sets WHERE status = 'pending' AND NOT forgotten AND expires_at > datetime('now') "
        "ORDER BY created_at, rowid"
    ).fetchall():
        if origin is not None and permissions.origin_of(row["actor"]) != origin:
            continue
        if conversation_id is not None and row["conversation_id"] != conversation_id:
            continue
        found.append({
            "id": row["id"], "summary": row["summary"], "created_at": row["created_at"],
            "count": row["transactions"], **_request(conn, row, store.entries_of(conn, row["id"])),
        })
    return found


def outcome(conn: sqlite3.Connection, change_id: str, origin: str) -> dict:
    """How a change that `origin` asked for stands: {change_id, status, summary, consequence,
    request (while waiting), reason, result, left_out (transactions the person unticked)}. Status is waiting, applied, undone, declined, lapsed, stale or failed.
    Raises ActionError `not_found`, also for another origin's change."""
    row = conn.execute(
        "SELECT *, expires_at <= datetime('now') AS past FROM change_sets WHERE id = ?", (change_id,)).fetchone()
    if row is None or permissions.origin_of(row["actor"]) != origin:
        raise ActionError("not_found", "There is no such change.")
    status, reason = row["status"], row["error"]
    if engine.running(change_id):
        status, reason = "waiting", None
    elif status == "pending":
        status = "lapsed" if row["past"] else "waiting"
    elif status == "cancelled":
        status = "failed" if reason else "declined"
    else:
        status = {"reverted": "undone", "expired": "lapsed"}.get(status, status)
    return {
        "change_id": change_id, "status": status, "summary": row["summary"], "consequence": row["consequence"],
        "request": as_request(row["summary"]) if status == "waiting" else None,
        "reason": reason, "result": json.loads(row["result_json"]) if row["result_json"] else None,
        "left_out": json.loads(row["remember_json"] or "{}").get("left_out", []),
    }


# --- rows in words ---------------------------------------------------------------------


def _transactions(conn: sqlite3.Connection, entries: list[Entry]) -> dict[str, dict]:
    """{id: date, payee, amount} of the transactions the entries are about; one that is gone
    is described as the log last had it."""
    ids = sorted({tid for e in entries for tid in e.transaction_ids()})
    found = []
    for tid in ids:
        row = read_row(conn, "transactions", {"id": tid})
        if row is None:
            row = next((e.before or e.after for e in entries if e.table == "transactions" and e.key["id"] == tid),
                       None)
        if row is not None:
            found.append(dict(row))
    return {
        r["id"]: {"transaction_id": r["id"], "date": r.get("txn_date"), "name": clean_text(r["payee"] or ""),
                  "amount": r.get("amount"), "direction": r.get("debit_credit")}
        for r in with_payee(conn, found)
    }


def named(conn: sqlite3.Connection, transaction_ids: list[str]) -> list[dict]:
    """{transaction_id, name} of transactions, as a list of what an undo left has them."""
    return names_of(conn, [Entry("transactions", {"id": tid}, {}, None) for tid in transaction_ids])


def _missing(tid: str) -> dict:
    return {"transaction_id": tid, "date": None, "name": "A deleted transaction", "amount": None, "direction": None}


def _row_name(
    conn: sqlite3.Connection, entry: Entry, accounts: dict | None = None, *, shown: bool = False
) -> str:
    """What a row that is not about a transaction is called. `accounts` has the labels
    of accounts the change removes, too. A rule `shown` to the person is told apart by
    what it matches, digits and all; a name that is stored is masked."""
    return clean_text(_thing_name(conn, entry, accounts), mask=not (shown and entry.table == "user_rules"))


def _statement_name(conn: sqlite3.Connection, row: dict, accounts: dict | None) -> str:
    """The account and the days covered, as a change's summary names a statement."""
    from finance_copilot.pipeline.ingest import statement_span

    days = {c: row.get(c) for c in ("statement_month", "period_start", "period_end", "printed_start", "printed_end")}
    labels = account_labels(conn) if accounts is None else accounts
    return f"{label_for_statement(labels, {'account_id': None, 'account_ref': None, **row})} ({statement_span(days)})"


def _thing_name(conn: sqlite3.Connection, entry: Entry, accounts: dict | None) -> str:
    row = read_row(conn, entry.table, entry.key) or entry.before or entry.full_after or {}
    if entry.table == "month_closes":
        return month_label(entry.key["month"])
    if entry.table == "statements":
        return _statement_name(conn, row, accounts)
    if entry.table == "accounts":
        return account_labels(conn).get(entry.key["id"]) or row.get("name") or "An account"
    if entry.table in ("learned_rule_suppressions", "payee_names"):
        printed = read_row(conn, "payee_names", {"counterparty_key": entry.key["counterparty_key"]})
        return (printed or row).get("name") or entry.key["counterparty_key"].title()
    if entry.table == "user_rules":
        return f"Rule for {row.get('pattern')}"
    if entry.table == "review_policies":
        return "The rule for small payments to people"
    if entry.table == "taxonomy_dismissals":
        return "Categories"
    if entry.table == "import_layouts":
        return "CSV layout"
    return row.get("name") or "A row"


def names_of(conn: sqlite3.Connection, entries: list[Entry]) -> list[dict]:
    """{transaction_id, name} of what the entries are about, each once."""
    about = _transactions(conn, entries)
    found: dict = {}
    for entry in entries:
        ids = entry.transaction_ids()
        for tid in ids:
            found[tid] = {"transaction_id": tid, "name": about.get(tid, _missing(tid))["name"]}
        if not ids:
            found[(entry.table, json.dumps(entry.key))] = {"transaction_id": None, "name": _row_name(conn, entry)}
    return list(found.values())


def _rows(conn: sqlite3.Connection, entries: list[Entry]) -> list[dict]:
    """One row per transaction, then one per other thing, in the order first changed."""
    entries = [e for e in entries if e.table not in ("feedback_stats", "import_layouts")]
    about = _transactions(conn, entries)
    words = _Words(conn, entries, about)
    tied = store.tied(entries)
    rows: dict = {}
    for entry in entries:
        ids = entry.transaction_ids()
        keys = ids or [(entry.table, json.dumps(entry.key))]
        for key in keys:
            row = rows.get(key)
            if row is None:
                head = about.get(key, _missing(key)) if ids else {
                    "transaction_id": None, "date": None,
                    "name": _row_name(conn, entry, words.names["account_id"], shown=True),
                    "amount": None, "direction": None}
                together = next((g for g in tied if key in g), set())
                row = rows[key] = {
                    **head, "again": True, "together": sorted(together - {key}), "removed": False,
                    "added": False, "facts": []}
            row["again"] = row["again"] and entry.followed
            # The row's own thing, not a label or a membership about it.
            if entry.table in _MADE_OR_GONE and (entry.table == "transactions" or not ids):
                row["removed"] |= entry.after is None
                row["added"] |= entry.before is None
            row["facts"] += words.facts(entry, key)
    for row in rows.values():
        if row["removed"]:
            row["facts"] = []  # that it goes says it; every field going to nothing does not
        elif row["added"]:
            row["facts"] = [f for f in row["facts"] if _worth_reading(row, f)]
    # The person's own first: a long list is cut, and those are what they look for.
    return sorted(rows.values(), key=lambda row: row["again"])


def _worth_reading(row: dict, fact: dict) -> bool:
    """Of something new, what the row's own name, date and amount do not say already."""
    if row["transaction_id"] is not None:
        return fact["fact"] not in ("Name", "Date", "Amount")
    return not (fact["fact"] == "Name" and fact["after"] == row["name"])


class _Words:
    def __init__(self, conn: sqlite3.Connection, entries: list[Entry], about: dict):
        self.about = about
        self.bar = get_confidence_threshold(conn)
        # Ids to names, from the ledger now and from what the change removed.
        self.names = {
            "category_id": dict(conn.execute("SELECT id, name FROM categories").fetchall()),
            "group_id": dict(conn.execute("SELECT id, name FROM transaction_groups").fetchall()),
            "account_id": account_labels(conn),
            "people": dict(conn.execute("SELECT id, name FROM people").fetchall()),
        }
        removed = {"categories": "category_id", "transaction_groups": "group_id", "people": "people",
                   "accounts": "account_id"}
        for entry in entries:
            if entry.table in removed:
                row = entry.before or entry.full_after
                name = account_label(row["name"], row["bank_name"], row["account_ref"]) \
                    if entry.table == "accounts" else row["name"]
                self.names[removed[entry.table]].setdefault(row["id"], name)
        self.names["subcategory_id"] = self.names["category_id"]

    def value(self, column: str, value):
        if value is None:
            return "No" if column == "review_snoozed_at" else None
        if column == "review_snoozed_at":
            return "Yes"
        if column == "enabled":
            return "Yes" if value else "No"
        if column in ("tags", "labels"):
            return parse_string_list(value) or None
        if column == "people":
            # A member holds a person's id, or a name typed in.
            return [
                self.names["people"].get(p) or ("a deleted person" if _ID.fullmatch(p) else p)
                for p in parse_string_list(value)] or None
        if column in self.names:
            return self.names[column].get(value) or f"a deleted {_GONE[column]}"
        return value

    def facts(self, entry: Entry, key) -> list[dict]:
        before, after = entry.before, entry.full_after
        if entry.table in _PRESENCE:
            return self._presence(entry, key, before, after)
        found = []
        for column, word in _FACTS.get(entry.table, {}).items():
            if before is not None and after is not None and column not in entry.after:
                continue
            if column == "enabled" and before is None:
                continue  # a new rule is on: that it was added says so
            stored = ((before or {}).get(column), (after or {}).get(column))
            was, now = self.value(column, stored[0]), self.value(column, stored[1])
            # Two people, groups or accounts may share a name.
            namesakes = column in self.names and stored[0] != stored[1] and was == now \
                and was != f"a deleted {_GONE.get(column)}"
            if column == "people":
                namesakes = was == now and parse_string_list(stored[0]) != parse_string_list(stored[1]) \
                    and "a deleted person" not in (was or [])
            if (was or "") == (now or "") and not namesakes and isinstance(was or now or "", str):
                continue  # nothing and empty text are one
            if was == now and not namesakes:
                continue
            kind = _KINDS.get(column, "text")
            if kind in ("text", "words"):
                was, now = _shown(was, now, (entry.table, column) in _EXACT)
                was, now = (None if v == "" else v for v in (was, now))  # nothing is "none", not a blank
                if namesakes:
                    now = f"{now} (another of the same name)"
            found.append({"fact": word, "kind": kind, "before": was, "after": now})
        # Confirming a guess changes only whose word it is, so the label being vouched for is
        # said, the same before and after. One whose label changes says that already.
        # A rule's label is a guess only while Check asks about it (annotations.guess_condition).
        relabelled = any(f["fact"] in ("Category", "Subcategory") for f in found)
        if entry.table == "annotations" and before and after and not relabelled \
                and after["source"] not in MACHINE_SOURCES and (
                before["source"] in MACHINE_SOURCES
                or before["source"] in REVIEWABLE_SOURCES - USER_LABEL_SOURCES
                and after["source"] != before["source"] and before["confidence"] < self.bar):
            label = clean_text(" › ".join(filter(None, (after["category"], after["subcategory"]))), FACT_LENGTH)
            found.append({"fact": "Category", "kind": "words", "before": label, "after": label})
        return found

    def _presence(self, entry: Entry, key, before, after) -> list[dict]:
        word, value = _PRESENCE[entry.table], "Yes"
        row = before or after
        if entry.table in ("transaction_links", "transfer_unpaired"):
            other = next((t for t in (row["txn_a"], row["txn_b"]) if t != key), None)
            value = self.about.get(other, _missing(other))["name"]
            if entry.table == "transaction_links":
                word = "Transfer" if row["link_type"] == "transfer" else "Linked"
        if before is not None and after is not None:
            return []
        # A transfer says the other payment's name.
        kind = "text" if value == "Yes" else "words"
        return [{"fact": word, "kind": kind, "before": value if before else None,
                 "after": value if after else None}]
