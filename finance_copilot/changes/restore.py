"""Undo: put back what is still as the change left it, leave what was edited since.

The work is done in units. Everything a change did to one transaction is a unit, two linked
transactions are one, and any other row is its own. A unit goes back whole or is left
whole, in its own savepoint. Units are tried until none more goes back, so a row that others
depend on follows them whatever the order. Counters are subtracted, never compared.

A later edit always stays, even one that chose the same value again. A decision the machine
made as follow-up work (`followed`, and nothing else says so) is no edit. A label a change
left, which was since decided again by a machine stage, is handed on instead: that later
change takes over this one's `before`, and the transfer records of the unit, so undoing it
puts the first label back. What is left passes on too (handover.py). A subcategory's name is
never put back by itself: it follows its id.

An ordinary sort records no change, so a label a machine stage gave with no later change on
the row is no edit either: what the change held of the row is put back over it.
"""
from __future__ import annotations

import json
import logging
import sqlite3
from dataclasses import dataclass, field, replace

from finance_copilot.actions import ActionError, get_action
from finance_copilot.actions.registry import Action
from finance_copilot.changes import handover, store
from finance_copilot.changes.recorder import held, key_json, read_row, same, shape
from finance_copilot.changes.rules import CLOCK_COLUMNS, COUNTERS
from finance_copilot.changes.store import Entry
from finance_copilot.db.connection import write_transaction
from finance_copilot.db.queries.categories import with_current_category
from finance_copilot.db.queries.common import dump_string_list, parse_string_list
from finance_copilot.db.queries.feedback_stats import classify_feedback
from finance_copilot.db.queries.groups import find_group_by_name
from finance_copilot.db.queries.months import month_label
from finance_copilot.db.queries.people import find_duplicate_person
from finance_copilot.db.queries.transfers import PAIR_SOURCE, SELF_CATEGORY
from finance_copilot.pipeline.sources import MACHINE_SOURCES, VERIFIED_SOURCES

logger = logging.getLogger(__name__)


@dataclass
class Undone:
    """What an undo did. `restored` counts the things put back (each transaction once, then
    each other thing) and `handed_on` the labels a later change took over; `left` is what
    stayed, each {transaction_id, name, why}.
    `taught` is [(transaction, category)]: the person's own labels the undo took away, given
    at `since`. `extra` is for an action with its own undo."""

    change_id: str
    restored: int = 0
    handed_on: int = 0
    transactions: list[str] = field(default_factory=list)
    left: list[dict] = field(default_factory=list)
    since: str | None = None
    taught: list[tuple[str, str]] = field(default_factory=list)
    extra: dict = field(default_factory=dict)


@dataclass(frozen=True)
class Record:
    """A stored change, as an action's own hooks see it."""

    id: str
    action: str
    input: dict
    summary: str
    actor: str
    status: str
    transactions: int
    created_at: str
    decided_at: str | None
    remember: dict = field(default_factory=dict)  # what the action stored: `change.remember`

    @property
    def at(self) -> str:
        """When it was made."""
        return self.decided_at or self.created_at


# Rows that name a subcategory.
_CATEGORISED = ("annotations", "user_rules", "review_policies")

_EDITED = "edited since"
_USED = "used since"
_CONFLICT = "it conflicts with a later change"
_NOTHING = "so there is nothing to undo."
# Why a unit is left (`left[].why`) -> what is said when that is the one reason for all of them.
_REFUSALS = {
    _EDITED: f"What this changed has been edited since, {_NOTHING}",
    _USED: "What this added is used now, so it can't be undone.",
    _CONFLICT: f"What this changed conflicts with a later change, {_NOTHING}",
    "in another group now": f"What this changed is in another group now, {_NOTHING}",
    "a person on it has been removed since": f"A person on it has been removed since, {_NOTHING}",
    "paired with another transaction now": f"This is paired with another transaction now, {_NOTHING}",
    "both sides are in one account now": f"Both sides are in one account now, {_NOTHING}",
    "labelled as something else now": f"One side is labelled as something else now, {_NOTHING}",
    "both sides of a transfer would be in one account":
        f"Both sides of a transfer would be in one account, {_NOTHING}",
    "another person has that name now": f"Another person has that name now, {_NOTHING}",
    "another group has that name now": f"Another group has that name now, {_NOTHING}",
    "another category has that name now": f"Another category has that name now, {_NOTHING}",
    "in a transfer now": f"This is in a transfer now, {_NOTHING}",
    "its transfer is gone": f"Its transfer is gone, {_NOTHING}",
}


class _Blocked(Exception):
    """A unit cannot go back."""

    def __init__(self, why: str, month_closed: bool = False):
        super().__init__(why)
        self.why = why
        self.month_closed = month_closed


def record_of(row: sqlite3.Row) -> Record:
    return Record(
        row["id"], row["action"], json.loads(row["input_json"]), row["summary"], row["actor"], row["status"],
        row["transactions"], row["created_at"], row["decided_at"], json.loads(row["remember_json"] or "{}"))


def action_of(record: Record) -> Action | None:
    try:
        found = get_action(record.action)
    except ActionError:
        return None
    return found if found.effect == "write" else None


def undo_until(conn: sqlite3.Connection, record: Record) -> str | None:
    """Until when the change can be undone (UTC), None when it cannot be."""
    found = action_of(record)
    if found is None or found.outside:
        return None
    own = getattr(found.handler, "undo_until", None)
    if own is not None:
        return own(conn, record)
    return conn.execute("SELECT datetime(?, ?)", (record.at, f"+{store.KEEP_MONTHS} months")).fetchone()[0]


def can_undo(conn: sqlite3.Connection, record: Record) -> bool:
    if record.status != "applied":
        return False
    until = undo_until(conn, record)
    return until is not None and until > conn.execute("SELECT datetime('now')").fetchone()[0]


def undo(conn: sqlite3.Connection, change_id: str) -> Undone:
    """Undo a change. Raises ActionError: `not_found`, or `conflict` when nothing is written
    (already undone, too old, a closed month, nothing left to put back). The check and the
    restore are one transaction under the write lock."""
    with write_transaction(conn):
        row = conn.execute("SELECT * FROM change_sets WHERE id = ? AND NOT forgotten", (change_id,)).fetchone()
        if row is None:
            raise ActionError("not_found", "There is no such change.")
        record = record_of(row)
        if record.status == "reverted":
            raise ActionError("conflict", "That change was already undone.")
        if record.status != "applied":
            raise ActionError("conflict", "That change was never made, so there is nothing to undo.")
        found = action_of(record)
        if not can_undo(conn, record):
            raise ActionError("conflict", "That change can't be undone any more.")
        check = getattr(found.handler, "check_undo", None)
        if check is not None:
            check(conn, record)
        own = getattr(found.handler, "undo", None)
        if own is not None:
            with held(conn):
                done = own(conn, record)
        else:
            done = _restore(conn, record, whole=getattr(found.handler, "whole", False))
        # What stayed is kept with the change, so the list can still say so later.
        remember = {**record.remember, "left": done.left} if done.left else record.remember
        conn.execute(
            "UPDATE change_sets SET status = 'reverted', reverted_at = datetime('now'), remember_json = ? "
            "WHERE id = ?", (json.dumps(remember, ensure_ascii=False) if remember else None, change_id))
    _after_undo(conn, found, done)
    return done


def _after_undo(conn: sqlite3.Connection, found: Action, done: Undone) -> None:
    after = getattr(found.handler, "after_undo", None)
    if after is None:
        return
    try:
        after(conn, done)
    except Exception:
        logger.exception("work after undoing change %s (%s) failed", done.change_id, found.name)
    finally:
        if conn.in_transaction:
            conn.rollback()


# --- the generic undo --------------------------------------------------------------------


def _restore(conn: sqlite3.Connection, record: Record, *, whole: bool) -> Undone:
    entries = store.entries_of(conn, record.id)
    counters = [e for e in entries if e.table in COUNTERS]
    renamed = [e for e in entries if e.name_only]
    units = _units(conn, [e for e in entries if e.table not in COUNTERS and not e.name_only])
    references = _references(conn)
    depth = _depths(conn, references)

    done = Undone(record.id, since=record.at)
    restored: list[Entry] = []
    handed: list[Entry] = []
    pending, why = dict(units), {}
    progress = True
    while pending and progress:
        progress = False
        for unit, members in list(pending.items()):
            try:
                put, passed = _restore_unit(conn, record, members, depth, references)
            except _Blocked as blocked:
                why[unit] = blocked
                continue
            restored += put
            handed += passed
            del pending[unit]
            progress = True

    closed = [e for unit, members in pending.items() if why[unit].month_closed for e in members]
    if closed:
        raise _closed_refusal(conn, closed)
    # Rows this change removed that cannot go back only because their transaction is in the
    # bin would be lost for good if the rest went back: this waits until it is back.
    if _in_the_bin(conn, [
        tid for members in pending.values() for e in members if e.after is None for tid in e.transaction_ids()
    ]):
        raise ActionError(
            "conflict", "Some of this is in a statement you deleted. Put the statement back first, then undo this.",
            left=[item for unit, members in pending.items() for item in _left(conn, members, why[unit].why)])
    done.left = [item for unit, members in pending.items() for item in _left(conn, members, why[unit].why)]
    if pending and whole:
        raise ActionError(
            "conflict", "Some of this has changed since, so it can't be undone.", left=done.left)
    if units and len(pending) == len(units):
        reasons = {blocked.why for blocked in why.values()}
        message = _REFUSALS[reasons.pop()] if len(reasons) == 1 else "Nothing here can be put back any more."
        raise ActionError("conflict", message, left=done.left)

    heirs = handover.hand_over(conn, record.id, pending.values())
    left = [e for members in pending.values() for e in members]
    for entry in counters:
        _subtract(conn, entry, left, heirs)
    followed = _names_follow_ids(conn, restored, renamed)
    for entry in restored:
        if entry.table == "month_closes":
            conn.execute(
                "INSERT INTO month_events (month, event) VALUES (?, ?)",
                (entry.key["month"], "reopen" if entry.before is None else "close"))

    done.handed_on = len(handed)
    done.transactions = sorted({tid for e in restored for tid in e.transaction_ids()} | followed)
    others = {(e.table, key_json(e.key)) for e in restored
              if not e.transaction_ids() and e.table != "import_layouts"}
    done.restored = len(done.transactions) + len(others)
    done.taught = _taught(restored + handed)
    return done


def _in_the_bin(conn: sqlite3.Connection, transaction_ids: list[str]) -> bool:
    return bool(transaction_ids) and conn.execute(
        "SELECT 1 FROM statement_bin b, json_each(b.contents, '$.transactions') t "
        "WHERE json_extract(t.value, '$.id') IN (SELECT value FROM json_each(?)) LIMIT 1",
        (json.dumps(transaction_ids),),
    ).fetchone() is not None


def _units(conn: sqlite3.Connection, entries: list[Entry]) -> dict:
    root: dict[str, str] = {}

    def find(tid: str) -> str:
        while root.setdefault(tid, tid) != tid:
            root[tid] = tid = root[root[tid]]
        return tid

    for entry in entries:
        ids = entry.transaction_ids()
        if ids:
            find(ids[0])
        for other in ids[1:]:
            root[find(other)] = find(ids[0])
    # A pair the change did not touch still joins the two payments it changed.
    for tid in list(root):
        for a, b in conn.execute(
            "SELECT txn_a, txn_b FROM transaction_links WHERE link_type = 'transfer' AND txn_a = ?", (tid,)
        ):
            if b in root:
                root[find(b)] = find(a)
    units: dict = {}
    for entry in entries:
        ids = entry.transaction_ids()
        unit = ("transaction", find(ids[0])) if ids else (entry.table, key_json(entry.key))
        units.setdefault(unit, []).append(entry)
    return units


def _restore_unit(
    conn, record: Record, members: list[Entry], depth: dict, references: list
) -> tuple[list[Entry], list[Entry]]:
    """Put one unit back: (entries restored, entries handed on). Raises _Blocked, and then
    nothing of the unit has been written."""
    conn.execute("SAVEPOINT fc_unit")
    try:
        plan, passed, heirs, over = [], [], set(), {}
        own_categories = {
            e.key["id"] for e in store.entries(
                conn, "l.change_set_id = ? AND l.table_name = 'categories' AND l.after_json IS NULL", (record.id,))}
        for entry in members:
            current = read_row(conn, entry.table, entry.key)
            if entry.as_left(current) and not _edited_later(conn, record.id, entry):
                plan.append(entry)
                continue
            if _sorted_since(conn, record.id, entry, current):
                plan.append(entry)
                held_now = current if entry.after is None else {c: current[c] for c in entry.watched if c in current}
                over[entry.id] = replace(entry, after=held_now)
                continue
            heir = None
            if entry.table == "annotations" and not entry.as_left(current):
                heir = _hand_on(conn, record.id, entry, current)
            if heir is None:
                raise _Blocked(_EDITED)
            passed.append(entry)
            heirs.add(heir)
        if heirs:
            _pass_on_transfer(conn, plan, heirs)
        # Removals first, referring tables before the ones referred to; then changes; then
        # rows coming back, the other way round.
        plan.sort(key=lambda e: (0, -depth[e.table]) if e.before is None
                  else (2, depth[e.table]) if e.after is None else (1, depth[e.table]))
        try:
            for entry in plan:
                if entry.before is None:
                    _refuse_if_used(conn, entry, references)
                write = over.get(entry.id, entry)
                linked = None
                if entry.table in _CATEGORISED and entry.before is not None \
                        and (entry.after is None or "subcategory_id" in write.after) \
                        and entry.before.get("subcategory_id") not in own_categories:
                    # One merged away since: the words stay. One this change removed is
                    # waited for.
                    linked = write.before
                    write = replace(write, before=with_current_category(conn, linked))
                if entry.table == "transaction_group_members" and entry.before is not None \
                        and (entry.after is None or "people" in entry.after):
                    write = _by_name(conn, record.id, write)
                _write(conn, write)
                if linked is not None:
                    store.link_later(conn, entry.table, entry.key, linked, write.before)
        except sqlite3.IntegrityError as error:
            if str(error) == "month_closed":
                raise _Blocked("in a closed month", month_closed=True) from error
            raise _Blocked(_CONFLICT) from error
        for entry in plan:
            _refuse_state(conn, entry)
    except BaseException:
        conn.execute("ROLLBACK TO fc_unit")
        conn.execute("RELEASE fc_unit")
        raise
    conn.execute("RELEASE fc_unit")
    return plan, passed


def _edited_later(conn: sqlite3.Connection, change_id: str, entry: Entry) -> bool:
    """Did a later change, still applied, write the same columns of the row? Its value may
    be the very one this change left; it is the later choice all the same. Only `followed`
    says a write was the machine's decision: a label's source does not."""
    return any(
        other.watched & entry.watched and not other.name_only
        for other in store.entries(
            conn, "s.status = 'applied' AND l.followed = 0 AND l.change_set_id != ? AND l.table_name = ? "
            "AND l.row_id = ? AND l.id > ?", (change_id, entry.table, key_json(entry.key), entry.id))
    )


def _sorted_since(conn: sqlite3.Connection, change_id: str, entry: Entry, current: dict | None) -> bool:
    """Is the label there now one a machine stage gave outside any change? Not a pair's: its
    link has to agree with it."""
    if entry.table != "annotations" or current is None or entry.as_left(current):
        return False
    if current["source"] in VERIFIED_SOURCES or current["source"] == PAIR_SOURCE:
        return False
    return all(o.name_only for o in store.entries(
        conn, "s.status = 'applied' AND l.change_set_id != ? AND l.table_name = 'annotations' AND l.row_id = ? "
        "AND l.id > ?", (change_id, key_json(entry.key), entry.id)))


def _pass_on_transfer(conn: sqlite3.Connection, plan: list[Entry], heirs: set[str]) -> None:
    """A unit moves as one: when its labels are handed on, so are its transfer link and
    its kept-apart record, to the same change."""
    paired = [e for e in plan if e.table in ("transaction_links", "transfer_unpaired")]
    if not paired:
        return
    if len(heirs) > 1:
        raise _Blocked(_EDITED)
    heir = heirs.pop()
    for entry in paired:
        plan.remove(entry)
        conn.execute("UPDATE change_log SET change_set_id = ? WHERE id = ?", (heir, entry.id))


def _by_name(conn: sqlite3.Connection, change_id: str, entry: Entry) -> Entry:
    """The membership as it can go back: a person removed since is on it by name, as
    removing a person leaves them. Where a change removed them, that change takes the link
    over, so undoing it makes the name the person again. One this change removed itself is
    waited for instead (_refuse_state)."""
    tags = parse_string_list(entry.before.get("people"))
    gone = []
    for tag in dict.fromkeys(tags):
        if conn.execute("SELECT 1 FROM people WHERE id = ?", (tag,)).fetchone():
            continue
        # A rename since undone is not what they were called.
        logged = store.entries(
            conn, "l.table_name = 'people' AND l.row_id = ? "
            "AND (s.status = 'applied' OR l.before_json IS NULL OR l.after_json IS NULL)",
            (key_json({"id": tag}),))[::-1]
        if logged and not any(e.change_set_id == change_id for e in logged):
            gone.append((tag, logged))
    if not gone:
        return entry
    # In the order they were removed, one step each, as the log of a removal reads.
    removed = {tag: next((e.id for e in logged if e.after is None), 0) for tag, logged in gone}
    people = tags
    for tag, logged in sorted(gone, key=lambda item: removed[item[0]]):
        name = (logged[0].full_after or logged[0].before)["name"]
        named = list(dict.fromkeys(name if t == tag else t for t in people))
        store.give_to_removal(conn, "people", tag, Entry(
            entry.table, entry.key, {**entry.before, "people": dump_string_list(people)},
            {"people": dump_string_list(named)}))
        people = named
    return replace(entry, before={**entry.before, "people": dump_string_list(people)})


def _write(conn: sqlite3.Connection, entry: Entry) -> None:
    """Take one row back to its `before`."""
    columns, _ = shape(conn, entry.table)
    where = " AND ".join(f'"{c}" IS ?' for c in entry.key)
    if entry.before is None:
        conn.execute(f'DELETE FROM "{entry.table}" WHERE {where}', list(entry.key.values()))
    elif entry.after is None:
        names = [c for c in columns if c in entry.before]
        place = entry.before.get("rowid")
        if place is not None and conn.execute(
            f'SELECT 1 FROM "{entry.table}" WHERE rowid = ?', (place,)
        ).fetchone() is None:
            names.append("rowid")
        quoted = ", ".join(f'"{c}"' for c in names)
        conn.execute(
            f'INSERT INTO "{entry.table}" ({quoted}) VALUES ({", ".join("?" * len(names))})',
            [entry.before[c] for c in names])
    else:
        names = [c for c in columns if c in entry.after and c in entry.before]
        assignments = ", ".join(f'"{c}" = ?' for c in names)
        conn.execute(
            f'UPDATE "{entry.table}" SET {assignments} WHERE {where}',
            [entry.before[c] for c in names] + list(entry.key.values()))


def _references(conn: sqlite3.Connection) -> list[tuple[str, str, str, str | None]]:
    """(child table, its column, parent table, parent column) of every foreign key."""
    tables = [r[0] for r in conn.execute(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND sql NOT LIKE 'CREATE VIRTUAL%'")]
    return [
        (table, r["from"], r["table"], r["to"])
        for table in tables for r in conn.execute(f'PRAGMA foreign_key_list("{table}")')
    ]


def _depths(conn: sqlite3.Connection, references: list) -> dict[str, int]:
    """How far down the foreign keys each table sits: a parent is lower than its children."""
    parents: dict[str, set[str]] = {}
    tables = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
    for child, _, parent, _ in references:
        if child != parent:
            parents.setdefault(child, set()).add(parent)
    found: dict[str, int] = {}

    def depth(table: str, seen: frozenset) -> int:
        if table not in found:
            above = [depth(p, seen | {table}) for p in parents.get(table, ()) if p not in seen]
            found[table] = 1 + max(above, default=-1)
        return found[table]

    return {table: depth(table, frozenset()) for table in tables}


def _refuse_if_used(conn: sqlite3.Connection, entry: Entry, references: list) -> None:
    """A row the change added stays when something refers to it now: deleting it would take
    that along (a cascade) or leave it pointing at nothing."""
    row = read_row(conn, entry.table, entry.key)
    for child, column, parent, to in references:
        if parent != entry.table:
            continue
        value = row[to or shape(conn, parent)[1][0]]
        if conn.execute(f'SELECT 1 FROM "{child}" WHERE "{column}" = ? LIMIT 1', (value,)).fetchone():
            raise _Blocked(_USED)
    # A label, rule or policy a change removed still needs its category to be put back. A
    # subcategory it can do without.
    if entry.table == "categories" and row["parent_id"] is None and conn.execute(
        "SELECT 1 FROM change_log l JOIN change_sets s ON s.id = l.change_set_id WHERE s.status = 'applied' "
        "AND l.after_json IS NULL AND l.table_name IN ('annotations', 'user_rules', 'review_policies') "
        "AND json_extract(l.before_json, '$.category_id') = ? LIMIT 1", (row["id"],)
    ).fetchone():
        raise _Blocked(_USED)
    # A statement in the bin still needs these to be put back. Not an account: put-back makes
    # a missing one again, and the bin lists every account there was.
    if entry.table in ("categories", "transaction_groups") and conn.execute(
        "SELECT 1 FROM statement_bin b, json_tree(b.contents) j WHERE j.atom = ? LIMIT 1", (row["id"],)
    ).fetchone():
        raise _Blocked(_USED)
    # People are tagged on group members by id, in a list: no foreign key says so.
    if entry.table == "people" and any(
        row["id"] in parse_string_list(r[0])
        for r in conn.execute("SELECT people FROM transaction_group_members WHERE people IS NOT NULL")
    ):
        raise _Blocked(_USED)


def _one_account(conn: sqlite3.Connection, a: str, b: str) -> bool:
    return conn.execute(
        "SELECT COUNT(DISTINCT s.account_id) = 1 AND COUNT(s.account_id) = 2 FROM transactions t "
        "JOIN statements s ON s.id = t.statement_id WHERE t.id IN (?, ?)", (a, b)
    ).fetchone()[0] == 1


def _transfer_of(conn: sqlite3.Connection, transaction_id: str) -> sqlite3.Row | None:
    return conn.execute(
        "SELECT * FROM transaction_links WHERE link_type = 'transfer' AND (txn_a = ? OR txn_b = ?)",
        (transaction_id, transaction_id),
    ).fetchone()


def _label_of(conn: sqlite3.Connection, transaction_id: str) -> tuple[str, str] | None:
    """(category, source)."""
    row = conn.execute(
        "SELECT category, source FROM annotations WHERE transaction_id = ?", (transaction_id,)).fetchone()
    return None if row is None else (row["category"], row["source"])


def _refuse_state(conn: sqlite3.Connection, entry: Entry) -> None:
    """Refuse an undo that makes something the app itself refuses to make, once the unit
    is written. The database does not check any of these."""
    row = read_row(conn, entry.table, entry.key)
    if entry.table == "annotations":
        # A transfer's two labels are Self Transfers, and a pairing's label has its link.
        tid = entry.key["transaction_id"]
        label = _label_of(conn, tid)
        linked = _transfer_of(conn, tid) is not None
        if "category" in entry.watched and linked and (label is None or label[0] != SELF_CATEGORY):
            raise _Blocked("in a transfer now")
        if row is not None and row["source"] == PAIR_SOURCE and not linked:
            raise _Blocked("its transfer is gone")
    if row is None:
        return
    if entry.table == "transaction_group_members":
        if conn.execute(
            "SELECT COUNT(*) FROM transaction_group_members WHERE transaction_id = ?", (row["transaction_id"],)
        ).fetchone()[0] > 1:
            raise _Blocked("in another group now")
        for tag in parse_string_list(row["people"]):
            if conn.execute("SELECT 1 FROM people WHERE id = ?", (tag,)).fetchone() is None and conn.execute(
                "SELECT 1 FROM change_log WHERE table_name = 'people' AND row_id = ?", (key_json({"id": tag}),)
            ).fetchone():
                raise _Blocked("a person on it has been removed since")
    elif entry.table == "transaction_links" and row["link_type"] == "transfer":
        for end in (row["txn_a"], row["txn_b"]):
            if conn.execute(
                "SELECT COUNT(*) FROM transaction_links WHERE link_type = 'transfer' AND (txn_a = ? OR txn_b = ?)",
                (end, end),
            ).fetchone()[0] > 1:
                raise _Blocked("paired with another transaction now")
        if _one_account(conn, row["txn_a"], row["txn_b"]):
            raise _Blocked("both sides are in one account now")
        for end in (row["txn_a"], row["txn_b"]):
            label = _label_of(conn, end)
            if label is None or label[0] != SELF_CATEGORY:
                raise _Blocked("labelled as something else now")
    elif entry.table == "statements":
        for link in conn.execute(
            "SELECT l.txn_a, l.txn_b FROM transaction_links l JOIN transactions t ON t.id IN (l.txn_a, l.txn_b) "
            "WHERE l.link_type = 'transfer' AND t.statement_id = ?", (row["id"],)
        ).fetchall():
            if _one_account(conn, link[0], link[1]):
                raise _Blocked("both sides of a transfer would be in one account")
    elif entry.table == "people" and find_duplicate_person(conn, row["name"], row["upi"], row["id"]):
        raise _Blocked("another person has that name now")
    elif entry.table == "transaction_groups" and find_group_by_name(conn, row["name"], row["id"]):
        raise _Blocked("another group has that name now")
    elif entry.table == "categories" and conn.execute(
        "SELECT 1 FROM categories WHERE id != ? AND parent_id IS ? AND fold(name) = fold(?)",
        (row["id"], row["parent_id"], row["name"]),
    ).fetchone():
        raise _Blocked("another category has that name now")


def _hand_on(conn: sqlite3.Connection, change_id: str, entry: Entry, current: dict | None) -> str | None:
    """When later changes' machine decisions (`followed`) lead from what this change left to
    what is there now, give the first of them this change's `before` and say which it is. A
    source only says which stage gave a label, so whether it can be decided again: only one a
    machine stage gave, or one removed. The person's own is never decided again."""
    if entry.full_after is not None and entry.full_after["source"] not in MACHINE_SOURCES:
        return None
    others = store.entries(
        conn, "s.status = 'applied' AND s.id != ? AND l.table_name = 'annotations' AND l.row_id = ?",
        (change_id, key_json(entry.key)))
    first, state = None, entry
    while others:
        step = next(
            (o for o in others if o.followed and (o.full_after or {}).get("source") in MACHINE_SOURCES
             and state.as_left(o.before)),
            None,
        )
        if step is None:
            return None
        others.remove(step)
        first, state = first or step, step
        if step.as_left(current):
            break
    else:
        return None

    before = entry.before
    if before is None:
        # The later change will remove the row, so nothing else may have gone into it.
        left = entry.full_after
        if first.before is None or any(
            not same(first.before.get(c), v) for c, v in left.items() if c not in CLOCK_COLUMNS
        ):
            return None
    elif first.before is not None:
        before = {**first.before, **{c: before[c] for c in entry.watched | (CLOCK_COLUMNS & set(before))
                                     if c in before}}
    store.save_entry(conn, first, before, first.full_after)
    return first.change_set_id


def _names_follow_ids(conn: sqlite3.Connection, restored: list[Entry], renamed: list[Entry]) -> set[str]:
    """Write every subcategory's name as it is now onto the labels an undo put back, and
    onto those of a subcategory it renamed back. The transactions whose text changed."""
    ids = {e.key["id"] for e in restored if e.table == "categories"}
    ids |= {e.before["subcategory_id"] for e in restored if e.table == "annotations" and e.before}
    changed: set[str] = set()
    for category_id in ids - {None}:
        where = ("FROM categories c WHERE c.id = annotations.subcategory_id AND c.parent_id IS NOT NULL "
                 "AND c.name IS NOT annotations.subcategory")
        found = [r[0] for r in conn.execute(
            f"SELECT transaction_id FROM annotations WHERE subcategory_id = ? AND EXISTS (SELECT 1 {where})",
            (category_id,))]
        if found:
            conn.execute(
                "UPDATE annotations SET subcategory = (SELECT name FROM categories WHERE id = ?) "
                "WHERE subcategory_id = ?", (category_id, category_id))
            changed.update(found)
    # A rename's own entries count as put back when the name they held is gone.
    for entry in renamed:
        row = read_row(conn, "annotations", entry.key)
        if row is not None and row["subcategory"] == entry.before["subcategory"]:
            changed.add(entry.key["transaction_id"])
    return changed


def _subtract(conn: sqlite3.Connection, entry: Entry, left: list[Entry], heirs: dict[int, str]) -> None:
    """Take a change's share back out of one counter row, leaving what others added and
    what was counted for the labels that stay. A label handed to a later change takes its
    count along. The row goes when nothing is left on it."""
    columns = COUNTERS[entry.table]
    before, after = entry.before or {}, entry.full_after or {}
    added = {c: after.get(c, 0) - before.get(c, 0) for c in columns}
    # An answer counts under the label it answered. A label follow-up decided earned none.
    for e in left:
        if e.table != "annotations" or e.followed or not e.before \
                or (e.before["source"], e.before["category"]) != (entry.key["source"], entry.key["category"]):
            continue
        kind = classify_feedback(e.before, e.full_after or {})
        if added[kind] <= 0:
            continue
        added[kind] -= 1
        if e.id in heirs:
            _give_count(conn, heirs[e.id], entry, kind)
    if not any(added.values()):
        return
    current = read_row(conn, entry.table, entry.key)
    where = " AND ".join(f'"{c}" IS ?' for c in entry.key)
    if current is None:
        if any(v < 0 for v in added.values()):
            _write(conn, Entry(entry.table, entry.key, entry.before, None))
        return
    remaining = {c: max(current[c] - added[c], 0) for c in columns}
    if not any(remaining.values()):
        conn.execute(f'DELETE FROM "{entry.table}" WHERE {where}', list(entry.key.values()))
        return
    if before and current["updated_at"] == after.get("updated_at"):
        remaining["updated_at"] = before["updated_at"]
    assignments = ", ".join(f'"{c}" = ?' for c in remaining)
    conn.execute(
        f'UPDATE "{entry.table}" SET {assignments} WHERE {where}',
        list(remaining.values()) + list(entry.key.values()))


def _give_count(conn: sqlite3.Connection, change_id: str, counter: Entry, kind: str) -> None:
    """Add one count to what a change takes back when it is undone."""
    held = store.entries(
        conn, "l.change_set_id = ? AND l.table_name = ? AND l.row_id = ?",
        (change_id, counter.table, key_json(counter.key)))
    if held:
        store.save_entry(conn, held[0], held[0].before, {**held[0].full_after, kind: held[0].full_after[kind] + 1})
        return
    row = read_row(conn, counter.table, counter.key)
    counts = {c: int(c == kind) for c in COUNTERS[counter.table]}
    store.add_entry(conn, change_id, Entry(counter.table, counter.key, None, {**row, **counts}))


def _taught(entries: list[Entry]) -> list[tuple[str, str]]:
    """The labels a change gave as the person's own, which undoing it takes away."""
    taught = []
    for entry in entries:
        after = entry.full_after
        if entry.table == "annotations" and after and after["source"] == "manual" and (
            not entry.before or (entry.before["source"], entry.before["category"]) != ("manual", after["category"])
        ):
            taught.append((after["transaction_id"], after["category"]))
    return taught


def _left(conn: sqlite3.Connection, members: list[Entry], why: str) -> list[dict]:
    from finance_copilot.changes.view import names_of

    return [{**item, "why": why} for item in names_of(conn, members)]


def _closed_refusal(conn: sqlite3.Connection, entries: list[Entry]) -> ActionError:
    # One JSON list, not one variable each: a change can be about every transaction.
    ids = json.dumps(sorted({tid for e in entries for tid in e.transaction_ids()}))
    listed = "(SELECT value FROM json_each(?))"
    found = conn.execute(
        "SELECT MIN(m.month) FROM month_closes m JOIN transactions t ON substr(t.txn_date, 1, 7) = m.month "
        f"WHERE t.id IN {listed} OR t.id IN (SELECT o.id FROM transaction_links l JOIN transactions o "
        f"ON o.id IN (l.txn_a, l.txn_b) WHERE l.txn_a IN {listed} OR l.txn_b IN {listed})", (ids, ids, ids)
    ).fetchone()[0]
    if found is None:  # a link coming back into a closed month, not there now
        found = conn.execute(
            "SELECT MIN(month) FROM month_closes WHERE month IN "
            f"(SELECT substr(txn_date, 1, 7) FROM transactions WHERE id IN {listed})", (ids,)
        ).fetchone()[0]
    named = month_label(found) if found else "A month"
    return ActionError("month_closed", f"{named} is closed. Reopen it to undo this.", month=found)
