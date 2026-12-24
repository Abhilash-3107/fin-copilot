"""A partial undo gives the later change that edited a left row this one's `before`, for
the columns both hold, so undoing both ends where they started. And never more than that."""
from __future__ import annotations

import random

import pytest
from changes_helpers import (  # noqa: F401
    category_id,
    dump,
    edit,
    followed,
    label,
    ledger,
    one,
    sql,
    test_actions,
)
from test_change_undo import _REFUSED, _random_step

from finance_copilot import changes
from finance_copilot.actions import ActionError
from finance_copilot.changes import store
from finance_copilot.changes.recorder import key_json, read_row, shape
from finance_copilot.changes.rules import CLOCK_COLUMNS, COUNTERS, TOGETHER, TRACKED
from finance_copilot.db.connection import write_transaction
from finance_copilot.db.queries import statement_bin
from finance_copilot.db.queries.transfers import link_pair, unpair

pytestmark = pytest.mark.usefixtures("test_actions")


def undo(conn, change_id):
    try:
        return changes.undo(conn, change_id)
    except ActionError as error:
        return error


def value(conn, column, tid="t1", table="annotations"):
    where = "transaction_id" if table == "annotations" else "id"
    found = conn.execute(f"SELECT {column} FROM {table} WHERE {where} = ?", (tid,)).fetchone()
    return None if found is None else found[0]


def note(tid, text):
    return f"UPDATE transactions SET user_note = '{text}' WHERE id = '{tid}'"


def relabel(tid, category, source="manual"):
    return f"UPDATE annotations SET category = '{category}', source = '{source}' WHERE transaction_id = '{tid}'"


def labelled(*tids):
    conn = ledger()
    for tid in tids:
        conn.execute(*label(tid, "Shopping"))
    conn.commit()
    return conn


def both_undone(conn, start, first, later):
    assert not isinstance(undo(conn, first), ActionError)
    assert undo(conn, later).left == []
    assert dump(conn) == start


def as_follow_up_of(conn, first, step):
    """`step` recorded as first's follow-up work."""
    moved = edit(conn, step)
    conn.execute("UPDATE change_log SET change_set_id = ?, followed = 1 WHERE change_set_id = ?", (first, moved))
    conn.commit()


def test_a_row_the_follow_up_moved_is_not_left_with_an_undone_value():
    conn = labelled("t1", "t2")
    start = dump(conn)
    first = edit(conn, sql("UPDATE annotations SET source = 'manual' WHERE transaction_id = 't1'"))
    as_follow_up_of(conn, first, sql(relabel("t2", "Travel", "learned_rule")))
    later = edit(conn, sql(relabel("t2", "Health")))
    both_undone(conn, start, first, later)


def test_only_the_columns_both_hold_go_over():
    conn = labelled("t1", "t2")
    first = edit(conn, sql("UPDATE annotations SET category = 'Travel', merchant = 'A'"))
    later = edit(conn, sql("UPDATE annotations SET merchant = 'B' WHERE transaction_id = 't1'"))
    assert [left["transaction_id"] for left in undo(conn, first).left] == ["t1"]
    assert undo(conn, later).left == []
    assert (value(conn, "merchant"), value(conn, "category")) == (None, "Travel")
    assert (value(conn, "merchant", "t2"), value(conn, "category", "t2")) == (None, "Shopping")


def test_each_column_goes_to_the_first_later_change_that_holds_it():
    conn = labelled("t1", "t2")
    start = dump(conn)
    first = edit(conn, sql("UPDATE annotations SET category = 'Travel', merchant = 'A'"))
    merchant = edit(conn, sql("UPDATE annotations SET merchant = 'B' WHERE transaction_id = 't1'"))
    category = edit(conn, sql("UPDATE annotations SET category = 'Health' WHERE transaction_id = 't1'"))
    undo(conn, first)
    for change in (merchant, category):
        assert undo(conn, change).left == []
    assert dump(conn) == start


def test_a_row_the_first_change_added_goes_with_the_later_undo():
    conn = ledger()
    start = dump(conn)
    first = edit(conn, sql(label("t1", "Shopping"), label("t2", "Shopping")))
    later = edit(conn, sql(relabel("t1", "Travel")))
    both_undone(conn, start, first, later)


def test_a_row_something_else_went_into_is_not_removed():
    conn = ledger()
    first = edit(conn, sql(label("t1", "Shopping"), note("t2", "a")))
    conn.execute("UPDATE annotations SET merchant = 'Mine'")  # no change holds this
    conn.commit()
    later = edit(conn, sql(relabel("t1", "Travel")))
    undo(conn, first)
    assert undo(conn, later).left == []
    assert (value(conn, "category"), value(conn, "merchant")) == ("Shopping", "Mine")


def test_a_row_the_first_change_removed_comes_back_with_the_later_undo():
    conn = labelled("t1", "t2")
    start = dump(conn)
    first = edit(conn, sql("DELETE FROM annotations"))
    later = edit(conn, sql(label("t1", "Travel")))
    both_undone(conn, start, first, later)


@pytest.mark.parametrize("order", [(1, 0, 2), (0, 1, 2), (0, 2, 1), (1, 2, 0)])
def test_three_changes_in_a_chain(order):
    conn = ledger()
    start = dump(conn)
    made = [edit(conn, sql(note("t1", text), note(tid, text))) for text, tid in
            (("a", "t2"), ("b", "t3"), ("c", "u1"))]
    for index in order:
        assert not isinstance(undo(conn, made[index]), ActionError)
    assert dump(conn) == start


def test_the_later_change_partly_undone_passes_on_what_it_was_given():
    conn = ledger()
    start = dump(conn)
    first = edit(conn, sql(note("t1", "a"), note("t2", "a"), note("t3", "a")))
    second = edit(conn, sql(note("t1", "b"), note("t2", "b")))
    third = edit(conn, sql(note("t1", "c")))
    undo(conn, first)
    assert [left["transaction_id"] for left in undo(conn, second).left] == ["t1"]
    assert undo(conn, third).left == []
    assert dump(conn) == start


def test_a_refused_undo_hands_nothing_on():
    conn = ledger()
    first = edit(conn, sql(note("t1", "a")))
    later = edit(conn, sql(note("t1", "b")))
    assert isinstance(undo(conn, first), ActionError)
    undo(conn, later)
    assert value(conn, "user_note", table="transactions") == "a"


def unpaired_and_noted():
    conn = ledger()
    edit(conn, lambda c: link_pair(c, "t2", "u1"))
    start = dump(conn)

    def step(c):
        unpair(c, "t2")
        c.execute(note("t3", "x"))

    return conn, start, edit(conn, step)


@pytest.mark.parametrize("sides", [("t2",), ("u1",), ("t2", "u1")])
def test_one_later_change_takes_the_whole_transfer(sides):
    conn, start, first = unpaired_and_noted()
    later = edit(conn, sql(*[label(tid, "Travel", source="manual") for tid in sides]))
    both_undone(conn, start, first, later)


def test_a_transfer_two_later_changes_edited_is_not_handed_on():
    conn, _, first = unpaired_and_noted()
    one_side = edit(conn, sql(label("t2", "Travel", source="manual")))
    other = edit(conn, sql(label("u1", "Health", source="manual")))
    undo(conn, first)
    for change in (other, one_side):
        assert undo(conn, change).left == []
    assert one(conn, "SELECT COUNT(*) FROM annotations") == 0
    assert one(conn, "SELECT COUNT(*) FROM transaction_links") == 0


def counted(column, category="Shopping"):
    return (f"INSERT INTO feedback_stats (source, category, {column}) VALUES ('llm', '{category}', 1) "
            f"ON CONFLICT(source, category) DO UPDATE SET {column} = {column} + 1")


def counters(conn):
    return [tuple(r) for r in conn.execute(
        "SELECT category, confirmed, refined, corrected FROM feedback_stats ORDER BY category")]


def test_the_count_of_a_left_label_goes_with_it():
    conn = labelled("t1", "t2")
    start = dump(conn)
    first = edit(conn, sql("UPDATE annotations SET source = 'manual'", counted("confirmed"), counted("confirmed")))
    later = edit(conn, sql(relabel("t2", "Travel")))
    undo(conn, first)
    assert counters(conn) == [("Shopping", 1, 0, 0)]
    assert undo(conn, later).left == [] and counters(conn) == [] and dump(conn) == start


def test_the_count_kept_is_of_the_kind_that_was_left():
    conn = labelled("t1", "t2")
    first = edit(conn, sql("UPDATE annotations SET source = 'manual' WHERE transaction_id = 't1'",
                           relabel("t2", "Travel"), counted("confirmed"), counted("corrected")))
    edit(conn, sql(relabel("t2", "Health")))
    undo(conn, first)
    assert counters(conn) == [("Shopping", 0, 0, 1)]


def test_a_label_decided_by_follow_up_earned_no_count():
    conn = labelled("t1", "t2", "t3")
    first = edit(conn, sql(relabel("t1", "Travel"), counted("corrected")))
    as_follow_up_of(conn, first, sql(
        "UPDATE annotations SET category = 'Travel', source = 'learned_rule' WHERE transaction_id IN ('t2', 't3')"))
    edit(conn, sql(relabel("t2", "Health")))
    undo(conn, first)
    assert counters(conn) == []


def test_an_account_the_bin_only_listed_can_go():
    conn = ledger()
    conn.execute("INSERT INTO statements (id, bank_name, parser_version, statement_month, account_id) "
                 "VALUES ('s3', 'kotak', '1', '2026-09', 'a1')")  # so the old account stays
    conn.commit()
    move = edit(conn, sql("INSERT INTO accounts (id, bank_name) VALUES ('a9', 'new')",
                          "UPDATE statements SET account_id = 'a9' WHERE id = 's1'"))
    with write_transaction(conn):
        statement_bin.move_to_bin(conn, "s2", account_label="H", span="O")
    assert undo(conn, move).left == []
    assert one(conn, "SELECT COUNT(*) FROM accounts WHERE id = 'a9'") == 0


# --- why nothing could be put back -------------------------------------------------------


def refusal(conn, change_id) -> str:
    error = undo(conn, change_id)
    assert isinstance(error, ActionError)
    return error.message


def test_a_refusal_gives_the_one_reason_there_is():
    conn = ledger()
    edit(conn, lambda c: link_pair(c, "t2", "u1"))
    parted = edit(conn, lambda c: unpair(c, "t2"))
    conn.execute("UPDATE statements SET account_id = 'a1' WHERE id = 's2'")
    conn.commit()
    assert refusal(conn, parted) == "Both sides are in one account now, so there is nothing to undo."


def test_a_refusal_with_several_reasons_stays_neutral():
    conn = ledger()
    made = edit(conn, sql(note("t1", "a"), "INSERT INTO categories (id, name) VALUES ('c', 'Boats')"))
    conn.execute(*label("t2", "Boats", category_id="c"))
    conn.execute(note("t1", "mine"))
    conn.commit()
    assert refusal(conn, made) == "Nothing here can be put back any more."


# --- at random ---------------------------------------------------------------------------


def cells(conn) -> dict:
    """{(table, row key, column): value} of every tracked table, counters and clocks aside."""
    out = {}
    for table in TRACKED:
        if table in COUNTERS:
            continue
        key = shape(conn, table)[1]
        for row in conn.execute(f"SELECT * FROM {table}"):
            which = key_json({c: row[c] for c in key})
            out.update({(table, which, c): row[c] for c in row.keys() if c not in CLOCK_COLUMNS})
    return out


def differing(a: dict, b: dict) -> set:
    return {cell for cell in a.keys() | b.keys() if cell not in a or cell not in b or a[cell] != b[cell]}


def held_by(conn, entry) -> set:
    columns = shape(conn, entry.table)[0]
    whole = entry.before is None or entry.after is None
    return {(entry.table, key_json(entry.key), c) for c in (columns if whole else entry.watched)}


def left_alone(conn, change_id, done) -> set:
    """The cells of rows this undo said it left, that no other change still applied holds."""
    ids = {item["transaction_id"] for item in done.left}
    others = set()
    for entry in store.entries(conn, "s.status = 'applied' AND l.change_set_id != ?", (change_id,)):
        others |= held_by(conn, entry)
    found = set()
    for entry in store.entries_of(conn, change_id):
        about = entry.transaction_ids()
        if entry.table not in COUNTERS and (ids.intersection(about) if about else None in ids):
            found |= held_by(conn, entry)
    return found - others


def test_a_label_something_came_between_in_is_not_handed_on_in_part():
    """The label's columns are one: none goes over when one was rewritten in between."""
    conn = labelled("t1")
    first = edit(conn, sql(relabel("t1", "Travel"), note("t3", "n")))
    with write_transaction(conn):
        conn.execute("UPDATE annotations SET confidence = 0.3")
    later = edit(conn, sql(relabel("t1", "Groceries")))
    assert [left["transaction_id"] for left in undo(conn, first).left] == ["t1"]
    assert undo(conn, later).left == []
    assert value(conn, "category") == "Travel"


def not_handed(conn, change_id) -> list[tuple[set, set]]:
    """[(transactions, cells)] that must stay if this undo leaves them, although a later
    change holds some of them: something else went into a row the change added or removed,
    or (a transfer's label, link and kept-apart record, which move as one) more than one
    later change would take over."""
    entries = store.entries_of(conn, change_id)
    later = store.entries(conn, "s.status = 'applied' AND l.change_set_id != ?", (change_id,))
    paired = [set(e.transaction_ids()) for e in entries if e.table in store.PAIRED]
    sets: dict = {}
    for entry in entries:
        if entry.table in COUNTERS:
            continue
        about = set(entry.transaction_ids())
        transfer = entry.table in (*store.PAIRED, "annotations") and any(about & pair for pair in paired)
        whole = entry.before is None or entry.after is None
        if not (transfer or whole):
            continue
        mine = held_by(conn, entry)
        if transfer and not whole and entry.table == "annotations":
            mine = {c for c in mine if c[2] in TOGETHER["annotations"][0]}
        first = next((o for o in later if o.id > entry.id and held_by(conn, o) & mine), None)
        state = first.before if first else read_row(conn, entry.table, entry.key)
        full = entry.full_after
        came_between = not entry.as_left(state) if whole else state is None or any(
            state[c] != full[c] for _, _, c in mine if c in state and c != "subcategory")
        name = "transfer" if transfer else (entry.table, key_json(entry.key))
        found = sets.setdefault(name, {"ids": set(), "cells": set(), "firsts": set(), "between": False})
        found["ids"] |= about or {None}
        found["cells"] |= mine
        found["firsts"] |= {first.change_set_id} if first else set()
        found["between"] |= came_between
    return [(f["ids"], f["cells"]) for f in sets.values() if f["between"] or len(f["firsts"]) > 1]


def test_undone_in_any_order():
    finished = runs = 0
    for seed in range(300):
        rng = random.Random(seed)
        conn = ledger()
        start, made = cells(conn), []
        for n in range(8):
            steps = [_random_step(rng, n * 10 + i) for i in range(rng.choice([1, 1, 2, 3]))]

            def all_of(c, steps=steps):
                for step in steps:
                    step(c)

            try:
                change = edit(conn, all_of)
            except _REFUSED:
                continue
            if change is not None:
                made.append(change)
        allowed: set = set()
        progress = True
        while made and progress:
            progress = False
            for change in rng.sample(made, len(made)):
                before = cells(conn)
                held = set()
                for entry in store.entries_of(conn, change):
                    held |= held_by(conn, entry)
                stuck = not_handed(conn, change)
                done = undo(conn, change)
                if isinstance(done, ActionError):
                    assert cells(conn) == before, f"seed {seed}: a refused undo wrote"
                    continue
                allowed |= left_alone(conn, change, done)
                left = {item["transaction_id"] for item in done.left}
                for ids, kept in stuck:
                    if ids & left:
                        allowed |= kept
                touched = {c for c in differing(before, cells(conn)) if c[2] != "subcategory"}
                assert touched <= held, f"seed {seed}: changed what it does not hold {sorted(touched - held)[:4]}"
                made.remove(change)
                progress = True
        runs += 1
        if made:
            continue
        finished += 1
        ids = {(t, k) for t, k, c in allowed if c == "subcategory_id"}
        wrong = {c for c in differing(start, cells(conn)) - allowed if not (c[2] == "subcategory" and c[:2] in ids)}
        assert not wrong, f"seed {seed}: {sorted(wrong)[:6]}"
    print(f"{finished} of {runs} runs ended with everything undone")
    assert finished >= runs * 0.6, f"only {finished} of {runs} runs ended with everything undone"
