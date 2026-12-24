"""Undo puts back what is still as the change left it, and nothing else."""
from __future__ import annotations

import random
import sqlite3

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

from finance_copilot import changes
from finance_copilot.actions.errors import ActionError
from finance_copilot.changes.rules import TRACKED
from finance_copilot.db.connection import write_transaction
from finance_copilot.db.queries.categories import CategoryError, add_category, rename_subcategory
from finance_copilot.db.queries.taxonomy import dismiss_duplicate
from finance_copilot.db.queries.transactions import delete_payments
from finance_copilot.db.queries.transfers import link_pair, unpair, unpair_if_relabelled

pytestmark = pytest.mark.usefixtures("test_actions")


def source_of(conn, tid="t1"):
    row = conn.execute(
        "SELECT category, source, confidence, tags, merchant FROM annotations WHERE transaction_id = ?", (tid,)
    ).fetchone()
    return None if row is None else dict(row)


def confirm(conn, tid="t1"):
    return edit(conn, sql((
        "UPDATE annotations SET source = 'manual', confidence = 1.0, original_source = source "
        "WHERE transaction_id = ?", (tid,))))


def refused(conn, change_id, code: str = "conflict") -> ActionError:
    with pytest.raises(ActionError) as error:
        changes.undo(conn, change_id)
    assert error.value.code == code
    assert one(conn, "SELECT status FROM change_sets WHERE id = ?", change_id) == "applied"
    return error.value


def test_undo_puts_the_rows_back_and_says_how_many():
    conn = ledger()
    before = dump(conn)
    change = edit(conn, sql("UPDATE transactions SET user_note = 'a' WHERE id IN ('t1', 't2')",
                            label("t1", "Shopping")))
    done = changes.undo(conn, change)
    assert (done.restored, done.left, sorted(done.transactions)) == (2, [], ["t1", "t2"])
    assert dump(conn) == before
    assert one(conn, "SELECT status FROM change_sets WHERE id = ?", change) == "reverted"


def test_an_undone_change_cannot_be_undone_again():
    conn = ledger()
    change = edit(conn, sql("UPDATE transactions SET user_note = 'a' WHERE id = 't1'"))
    changes.undo(conn, change)
    with pytest.raises(ActionError, match="already undone"):
        changes.undo(conn, change)


def test_an_unknown_change_is_not_found():
    with pytest.raises(ActionError) as error:
        changes.undo(ledger(), "nope")
    assert error.value.code == "not_found"


def test_what_was_edited_since_is_left_and_named():
    conn = ledger()
    change = edit(conn, sql("UPDATE transactions SET user_note = 'a' WHERE id IN ('t1', 't2')"))
    edit(conn, sql("UPDATE transactions SET user_note = 'mine' WHERE id = 't2'"))
    done = changes.undo(conn, change)
    assert [(left["transaction_id"], left["name"]) for left in done.left] == [("t2", "TO OWN ACCOUNT")]
    assert one(conn, "SELECT user_note FROM transactions WHERE id = 't1'") is None
    assert one(conn, "SELECT user_note FROM transactions WHERE id = 't2'") == "mine"


def test_nothing_to_put_back_is_refused_and_changes_nothing():
    conn = ledger()
    change = edit(conn, sql("UPDATE transactions SET user_note = 'a' WHERE id = 't1'"))
    conn.execute("UPDATE transactions SET user_note = 'b' WHERE id = 't1'")
    conn.commit()
    error = refused(conn, change)
    assert [left["transaction_id"] for left in error.extra["left"]] == ["t1"]


def test_an_edit_to_another_column_does_not_block():
    conn = ledger()
    change = edit(conn, sql("UPDATE transactions SET display_name = 'Lunch' WHERE id = 't1'"))
    edit(conn, sql("UPDATE transactions SET user_note = 'team' WHERE id = 't1'"))
    assert changes.undo(conn, change).left == []
    row = conn.execute("SELECT display_name, user_note FROM transactions WHERE id = 't1'").fetchone()
    assert tuple(row) == (None, "team")


def test_a_whole_change_is_refused_if_any_of_it_changed():
    conn = ledger()
    change = edit(conn, sql("UPDATE transactions SET user_note = 'a' WHERE id IN ('t1', 't2')"),
                  action="test_whole")
    edit(conn, sql("UPDATE transactions SET user_note = 'mine' WHERE id = 't2'"))
    refused(conn, change)
    assert one(conn, "SELECT user_note FROM transactions WHERE id = 't1'") == "a"


# --- columns that mean something together ----------------------------------------------


@pytest.mark.parametrize("later", [
    "category = 'Travel'", "confidence = 0.5", "source = 'rule'", "subcategory = 'Flights'",
])
def test_a_confirmation_is_not_undone_once_the_label_moved_on(later):
    conn = ledger()
    edit(conn, sql(label("t1", "Shopping")))
    change = confirm(conn)
    edit(conn, sql(f"UPDATE annotations SET {later} WHERE transaction_id = 't1'"))
    kept = source_of(conn)
    refused(conn, change)
    assert source_of(conn) == kept


@pytest.mark.parametrize("column, value", [("tags", '["trip"]'), ("merchant", "Acme")])
def test_a_later_tag_or_merchant_edit_survives_the_undo_of_a_category(column, value):
    conn = ledger()
    edit(conn, sql(label("t1", "Shopping", source="manual", confidence=1.0)))
    change = edit(conn, sql("UPDATE annotations SET category = 'Travel' WHERE transaction_id = 't1'"))
    edit(conn, sql((f"UPDATE annotations SET {column} = ? WHERE transaction_id = 't1'", (value,))))
    assert changes.undo(conn, change).left == []
    found = source_of(conn)
    assert (found["category"], found[column]) == ("Shopping", value)


def test_a_rules_category_and_subcategory_are_one():
    conn = ledger()
    shopping, travel = category_id(conn, "Shopping"), category_id(conn, "Travel")
    edit(conn, sql(("INSERT INTO user_rules (id, pattern, category_id) VALUES ('r', 'x', ?)", (shopping,))))
    change = edit(conn, sql(("UPDATE user_rules SET category_id = ? WHERE id = 'r'", (travel,))))
    sub = one(conn, "SELECT id FROM categories WHERE parent_id = ?", travel)
    edit(conn, sql(("UPDATE user_rules SET subcategory_id = ? WHERE id = 'r'", (sub,))))
    refused(conn, change)


# --- units, and states the app refuses -------------------------------------------------


def pair(conn, a="t2", b="u1"):
    return edit(conn, sql(
        ("INSERT INTO transaction_links (id, txn_a, txn_b, link_type) VALUES ('l', ?, ?, 'transfer')", (a, b)),
        label(a, "Self Transfers", source="pair", confidence=1.0),
        label(b, "Self Transfers", source="pair", confidence=1.0),
    ))


def test_two_linked_transactions_go_back_together_or_not_at_all():
    conn = ledger()
    change = pair(conn)
    edit(conn, sql("UPDATE annotations SET category = 'Travel', source = 'manual' WHERE transaction_id = 'u1'"))
    refused(conn, change)
    assert one(conn, "SELECT COUNT(*) FROM transaction_links") == 1
    assert source_of(conn, "t2")["category"] == "Self Transfers"


def test_a_transfer_is_not_put_back_inside_one_account():
    conn = ledger()
    pair(conn)
    change = edit(conn, sql("DELETE FROM transaction_links", "DELETE FROM annotations"))
    conn.execute("UPDATE statements SET account_id = 'a1' WHERE id = 's2'")
    conn.commit()
    refused(conn, change)
    assert one(conn, "SELECT COUNT(*) FROM transaction_links") == 0


def test_a_payment_is_not_put_into_two_transfers():
    conn = ledger()
    pair(conn)
    change = edit(conn, sql("DELETE FROM transaction_links", "DELETE FROM annotations"))
    conn.execute("INSERT INTO transaction_links (id, txn_a, txn_b, link_type) VALUES ('m', 't2', 'u2', 'transfer')")
    conn.commit()
    refused(conn, change)
    assert one(conn, "SELECT COUNT(*) FROM transaction_links") == 1


def group(conn, gid, name):
    return edit(conn, sql((
        "INSERT INTO transaction_groups (id, name) VALUES (?, ?)", (gid, name))))


def test_a_payment_is_not_put_into_two_groups():
    conn = ledger()
    group(conn, "g", "Goa")
    group(conn, "h", "Hampi")
    edit(conn, sql("INSERT INTO transaction_group_members (group_id, transaction_id) VALUES ('g', 't1')"))
    change = edit(conn, sql("DELETE FROM transaction_group_members"))
    edit(conn, sql("INSERT INTO transaction_group_members (group_id, transaction_id) VALUES ('h', 't1')"))
    refused(conn, change)


@pytest.mark.parametrize("make, again", [
    ("INSERT INTO people (id, name) VALUES ('p', 'Asha')", "INSERT INTO people (id, name) VALUES ('q', ' asha')"),
    ("INSERT INTO transaction_groups (id, name) VALUES ('p', 'Goa')",
     "INSERT INTO transaction_groups (id, name) VALUES ('q', 'GOA')"),
])
def test_a_name_taken_since_is_not_doubled(make, again):
    conn = ledger()
    edit(conn, sql(make))
    table = make.split()[2]
    change = edit(conn, sql(f"DELETE FROM {table} WHERE id = 'p'"))
    edit(conn, sql(again))
    refused(conn, change)
    assert one(conn, f"SELECT COUNT(*) FROM {table}") == 1


def test_an_added_thing_that_is_used_now_stays():
    """Deleting it would cascade to, or orphan, work done since."""
    conn = ledger()
    change = group(conn, "g", "Goa")
    edit(conn, sql("INSERT INTO transaction_group_members (group_id, transaction_id) VALUES ('g', 't1')"))
    refused(conn, change)
    assert one(conn, "SELECT COUNT(*) FROM transaction_group_members") == 1


def test_an_added_person_on_a_group_stays():
    conn = ledger()
    change = edit(conn, sql("INSERT INTO people (id, name) VALUES ('p', 'Asha')"))
    group(conn, "g", "Goa")
    edit(conn, sql("INSERT INTO transaction_group_members (group_id, transaction_id, people) "
                   "VALUES ('g', 't1', '[\"p\"]')"))
    refused(conn, change)


def test_rows_that_depend_on_each_other_go_back_in_any_order():
    conn = ledger()
    before = dump(conn)
    change = edit(conn, sql(
        "INSERT INTO transaction_groups (id, name) VALUES ('g', 'Goa')",
        "INSERT INTO transaction_group_members (group_id, transaction_id) VALUES ('g', 't1')",
        "INSERT INTO categories (id, name) VALUES ('c', 'Boats')",
        "INSERT INTO categories (id, name, parent_id) VALUES ('c1', 'Oars', 'c')",
        label("t1", "Boats", source="manual", category_id="c", subcategory_id="c1", subcategory="Oars"),
    ))
    after = dump(conn)
    assert changes.undo(conn, change).left == []
    assert dump(conn) == before
    again = edit(conn, lambda c: sql(
        "INSERT INTO transaction_groups (id, name) VALUES ('g', 'Goa')",
        "INSERT INTO transaction_group_members (group_id, transaction_id) VALUES ('g', 't1')",
        "INSERT INTO categories (id, name) VALUES ('c', 'Boats')",
        "INSERT INTO categories (id, name, parent_id) VALUES ('c1', 'Oars', 'c')",
        label("t1", "Boats", source="manual", category_id="c", subcategory_id="c1", subcategory="Oars"),
    )(c))
    assert dump(conn) == after
    removed = edit(conn, sql("DELETE FROM annotations", "DELETE FROM transaction_groups",
                             "DELETE FROM categories WHERE id = 'c1'", "DELETE FROM categories WHERE id = 'c'"))
    assert changes.undo(conn, removed).left == []
    assert dump(conn) == after
    assert again


# --- closed months ---------------------------------------------------------------------


def close(conn, month="2026-10"):
    return edit(conn, sql(("INSERT INTO month_closes (month, summary) VALUES (?, '{}')", (month,))))


def test_an_undo_that_touches_a_closed_month_is_refused_whole():
    conn = ledger()
    change = edit(conn, sql(label("t1", "Shopping"), label("t3", "Travel")))
    close(conn)
    error = refused(conn, change, "month_closed")
    assert "October 2026" in error.message and "Reopen" in error.message
    assert one(conn, "SELECT COUNT(*) FROM annotations") == 2


def test_an_edit_a_closed_month_allows_can_be_undone():
    conn = ledger()
    change = edit(conn, sql("UPDATE transactions SET display_name = 'Lunch' WHERE id = 't1'"))
    close(conn)
    assert changes.undo(conn, change).left == []


def test_undoing_a_close_reopens_and_says_so_in_the_history():
    conn = ledger()
    change = close(conn)
    changes.undo(conn, change)
    assert one(conn, "SELECT COUNT(*) FROM month_closes") == 0
    assert [r[0] for r in conn.execute("SELECT event FROM month_events")] == ["reopen"]


def test_undoing_a_reopen_closes_again_and_says_so_in_the_history():
    conn = ledger()
    close(conn)
    change = edit(conn, sql("DELETE FROM month_closes"))
    changes.undo(conn, change)
    assert one(conn, "SELECT COUNT(*) FROM month_closes") == 1
    assert [r[0] for r in conn.execute("SELECT event FROM month_events")] == ["close"]


# --- counters --------------------------------------------------------------------------


COUNT = ("INSERT INTO feedback_stats (source, category, confirmed) VALUES ('llm', 'Shopping', 1) "
         "ON CONFLICT(source, category) DO UPDATE SET confirmed = confirmed + 1, updated_at = datetime('now')")


def test_counters_give_back_only_what_the_change_added():
    conn = ledger()
    first = edit(conn, sql(label("t1", "Shopping"), COUNT))
    second = edit(conn, sql(label("t2", "Shopping"), COUNT))
    changes.undo(conn, first)
    assert one(conn, "SELECT confirmed FROM feedback_stats") == 1
    changes.undo(conn, second)
    assert one(conn, "SELECT COUNT(*) FROM feedback_stats") == 0


def test_counters_stay_when_nothing_else_can_be_put_back():
    conn = ledger()
    change = edit(conn, sql(label("t1", "Shopping"), COUNT))
    edit(conn, sql("UPDATE annotations SET category = 'Travel', source = 'manual'"))
    refused(conn, change)
    assert one(conn, "SELECT confirmed FROM feedback_stats") == 1


# --- labels decided again by machine -----------------------------------------------------


def decide(conn, tid, category, source="learned_rule"):
    """A change that carries a machine's decision, as an answer's follow-up does."""
    return followed(conn, edit(conn, sql((
        "UPDATE annotations SET category = ?, source = ?, confidence = 0.8 WHERE transaction_id = ?",
        (category, source, tid)))))


@pytest.mark.parametrize("order", [(0, 1), (1, 0)])
def test_a_label_decided_again_later_is_handed_on(order):
    conn = ledger()
    edit(conn, sql(label("t1", "Uncategorized", confidence=0.1)))
    before = dump(conn)["annotations"]
    made = [decide(conn, "t1", "Shopping"), decide(conn, "t1", "Travel")]
    first = changes.undo(conn, made[order[0]])
    assert first.left == []
    if order[0] == 0:
        assert (source_of(conn)["category"], first.restored, first.handed_on) == ("Travel", 0, 1)
    changes.undo(conn, made[order[1]])
    assert dump(conn)["annotations"] == before


def test_a_new_label_decided_again_later_is_handed_on():
    conn = ledger()
    first = edit(conn, sql(label("t1", "Shopping", source="learned_rule")))
    second = decide(conn, "t1", "Travel")
    changes.undo(conn, first)
    changes.undo(conn, second)
    assert source_of(conn) is None


def test_a_label_the_person_answered_since_is_not_handed_on():
    conn = ledger()
    edit(conn, sql(label("t1", "Uncategorized", confidence=0.1)))
    first = decide(conn, "t1", "Shopping")
    decide(conn, "t1", "Travel", source="manual")
    refused(conn, first)


def test_decisions_after_an_undo_are_carried_into_the_live_changes():
    conn = ledger()
    edit(conn, sql(label("t1", "Uncategorized", confidence=0.1)))
    before = dump(conn)["annotations"]
    change = decide(conn, "t1", "Shopping")
    with write_transaction(conn), changes.carrying(conn):
        conn.execute("UPDATE annotations SET category = 'Travel', confidence = 0.7")
    assert changes.undo(conn, change).left == []
    assert dump(conn)["annotations"] == before


# --- everything, in any order of edits ----------------------------------------------------


_REFUSED = (sqlite3.IntegrityError, CategoryError)  # steps the app would refuse too


def _random_step(rng: random.Random, n: int):
    """One edit of the kinds the app makes, over every table a change records."""
    tid = rng.choice(["t1", "t2", "t3", "u1", "u2"])
    text = rng.choice(["a", "b", None, "O'Brien \U0001F355"])

    def note(conn):
        conn.execute("UPDATE transactions SET user_note = ? WHERE id = ?", (text, tid))

    def relabel(conn):
        category = rng.choice(["Shopping", "Travel"])
        unpair_if_relabelled(conn, tid, category)
        conn.execute(
            "INSERT INTO annotations (id, transaction_id, category, source, confidence) VALUES (?, ?, ?, 'manual', 1.0) "
            "ON CONFLICT(transaction_id) DO UPDATE SET category = excluded.category, subcategory = NULL, "
            "subcategory_id = NULL, source = excluded.source",
            (f"n{n}", tid, category))

    def subcategorise(conn):
        row = conn.execute(
            "SELECT c.id, c.name, p.name AS parent, p.id AS parent_id FROM categories c "
            "JOIN categories p ON p.id = c.parent_id ORDER BY c.id LIMIT 1 OFFSET ?", (rng.randrange(3),)).fetchone()
        unpair_if_relabelled(conn, tid, row["parent"])
        conn.execute(
            "INSERT INTO annotations (id, transaction_id, category, category_id, subcategory, subcategory_id, source) "
            "VALUES (?, ?, ?, ?, ?, ?, 'manual') ON CONFLICT(transaction_id) DO UPDATE SET "
            "category = excluded.category, category_id = excluded.category_id, subcategory = excluded.subcategory, "
            "subcategory_id = excluded.subcategory_id, source = excluded.source",
            (f"n{n}", tid, row["parent"], row["parent_id"], row["name"], row["id"]))

    def rename_sub(conn):
        row = conn.execute(
            "SELECT id FROM categories WHERE parent_id IS NOT NULL ORDER BY id LIMIT 1 OFFSET ?",
            (rng.randrange(3),)).fetchone()
        rename_subcategory(conn, row["id"], f"Sub {n}")

    def category(conn):
        add_category(conn, f"Cat {n}")

    def lookalike(conn):
        a, b = sorted(r[0] for r in conn.execute("SELECT id FROM categories ORDER BY id LIMIT 2 OFFSET ?",
                                                  (rng.randrange(4),)))
        dismiss_duplicate(conn, a, b)

    def unlabel(conn):
        conn.execute("DELETE FROM annotations WHERE transaction_id = ? AND source != 'pair'", (tid,))

    def tag(conn):
        conn.execute("UPDATE annotations SET tags = ? WHERE transaction_id = ?", (f'["{n}"]', tid))

    def join(conn):
        conn.execute("INSERT INTO transaction_groups (id, name) VALUES (?, ?)", (f"g{n}", f"G{n}"))
        conn.execute("DELETE FROM transaction_group_members WHERE transaction_id = ?", (tid,))
        conn.execute("INSERT INTO transaction_group_members (group_id, transaction_id) VALUES (?, ?)", (f"g{n}", tid))

    def drop_group(conn):
        conn.execute("DELETE FROM transaction_groups WHERE id = (SELECT MIN(id) FROM transaction_groups)")

    def pair(conn):
        if not conn.execute("SELECT 1 FROM transaction_links").fetchone():
            link_pair(conn, "t2", "u1")

    def part(conn):
        unpair(conn, "t2", remember=True)

    def remove(conn):
        delete_payments(conn, ["t3" if rng.random() < 0.5 else "u2"])

    def person(conn):
        conn.execute("INSERT INTO people (id, name) VALUES (?, ?)", (f"p{n}", f"P{n}"))

    def payee(conn):
        conn.execute("INSERT OR REPLACE INTO payee_names (counterparty_key, name) VALUES (?, ?)",
                     (rng.choice(["ASHA", "DEEPA"]), f"Name {n}"))

    def forget(conn):
        key = (rng.choice(["ASHA", "DEEPA"]), "debit")
        if not conn.execute("DELETE FROM learned_rule_suppressions WHERE counterparty_key = ? AND direction = ?",
                            key).rowcount:
            conn.execute("INSERT INTO learned_rule_suppressions (counterparty_key, direction) VALUES (?, ?)", key)

    def rule(conn):
        if not conn.execute("UPDATE user_rules SET enabled = 1 - enabled").rowcount or rng.random() < 0.3:
            conn.execute("INSERT INTO user_rules (id, pattern, category_id) VALUES (?, ?, ?)",
                         (f"r{n}", f"P{n}", category_id(conn, "Shopping")))

    def policy(conn):
        if not conn.execute("UPDATE review_policies SET max_amount = max_amount + 1").rowcount:
            conn.execute("INSERT INTO review_policies (id, kind, max_amount, category_id) "
                         "VALUES (?, 'small_personal_payment', 100, ?)", (f"q{n}", category_id(conn, "Shopping")))

    def account(conn):
        conn.execute("UPDATE accounts SET name = ? WHERE id = ?", (f"Account {n}", rng.choice(["a1", "a2"])))

    def statement(conn):
        conn.execute("INSERT INTO accounts (id, bank_name) VALUES (?, 'axis')", (f"a{n + 10}",))
        conn.execute("UPDATE statements SET account_id = ? WHERE id = ?", (f"a{n + 10}", rng.choice(["s1", "s2"])))

    def layout(conn):
        conn.execute("INSERT OR REPLACE INTO import_layouts (signature, mapping) VALUES (?, ?)",
                     (rng.choice(["x", "y"]), str(n)))

    def close(conn):
        if not conn.execute("DELETE FROM month_closes").rowcount:
            conn.execute("INSERT INTO month_closes (month, summary) VALUES ('2026-11', '{}')")

    def count(conn):
        conn.execute(COUNT)
        note(conn)

    return rng.choice([
        note, relabel, relabel, subcategorise, subcategorise, rename_sub, category, lookalike, unlabel, tag, join,
        drop_group, pair, pair, part, remove, person, payee, forget, rule, policy, account, statement, layout, close,
        count,
    ])


def test_undoing_everything_in_reverse_gives_the_ledger_back():
    touched: set[str] = set()
    for seed in range(60):
        rng = random.Random(seed)
        conn = ledger()
        states, made = [dump(conn)], []
        for n in range(16):
            try:
                change = edit(conn, _random_step(rng, n))
            except _REFUSED:
                continue
            if change is None:
                continue
            touched |= {r[0] for r in conn.execute(
                "SELECT table_name FROM change_log WHERE change_set_id = ?", (change,))}
            made.append(change)
            states.append(dump(conn))
            if rng.random() < 0.2:  # undo the latest, and carry on from there
                changes.undo(conn, made.pop())
                states.pop()
                assert dump(conn) == states[-1], f"seed {seed}"
        while made:
            assert changes.undo(conn, made.pop()).left == [], f"seed {seed}"
            states.pop()
            assert dump(conn) == states[-1], f"seed {seed}"
    assert touched == set(TRACKED)


def test_a_machines_write_is_not_carried_into_a_change_of_other_columns():
    conn = ledger()
    edit(conn, sql("UPDATE transactions SET review_snoozed_at = '2026-10-20 10:00:00' WHERE id = 't1'"))
    change = edit(conn, sql("UPDATE transactions SET user_note = 'a' WHERE id = 't1'"))
    with write_transaction(conn), changes.carrying(conn):
        conn.execute("UPDATE transactions SET review_snoozed_at = NULL WHERE id = 't1'")
    assert changes.undo(conn, change).left == []
    assert one(conn, "SELECT review_snoozed_at FROM transactions WHERE id = 't1'") is None


def test_the_refusal_of_a_used_addition_says_so():
    conn = ledger()
    change = group(conn, "g", "Goa")
    edit(conn, sql("INSERT INTO transaction_group_members (group_id, transaction_id) VALUES ('g', 't1')"))
    assert "used now" in refused(conn, change).message
