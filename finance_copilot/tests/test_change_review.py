"""What a review of the change engine found, one or more tests for each."""
from __future__ import annotations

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
from pydantic import BaseModel

from finance_copilot import changes
from finance_copilot.actions import ActionError, registry
from finance_copilot.changes.recorder import RecorderError
from finance_copilot.db.connection import write_transaction
from finance_copilot.db.queries import statement_bin
from finance_copilot.db.queries.categories import add_category, rename_subcategory
from finance_copilot.db.queries.transactions import delete_payments, statement_balance_checks
from finance_copilot.db.queries.transfers import link_pair, unpair

pytestmark = pytest.mark.usefixtures("test_actions")

COUNT = ("INSERT INTO feedback_stats (source, category, confirmed) VALUES ('llm', 'Shopping', 1) "
         "ON CONFLICT(source, category) DO UPDATE SET confirmed = confirmed + 1")


def attempt(conn, change_id):
    """The undo, or the refusal."""
    try:
        return changes.undo(conn, change_id)
    except ActionError as error:
        return error


def row(conn, tid="t1"):
    found = conn.execute(
        "SELECT category, subcategory, source FROM annotations WHERE transaction_id = ?", (tid,)).fetchone()
    return None if found is None else tuple(found)


def links(conn):
    return one(conn, "SELECT COUNT(*) FROM transaction_links")


def subcategory(conn):
    food = category_id(conn, "Food & Dining")
    found = conn.execute("SELECT id, name FROM categories WHERE parent_id = ? ORDER BY name", (food,)).fetchone()
    return food, found["id"], found["name"]


def names_agree(conn) -> bool:
    return not conn.execute(
        "SELECT 1 FROM annotations a JOIN categories c ON c.id = a.subcategory_id WHERE c.name != a.subcategory"
    ).fetchone()


def food_label(conn, tid):
    food, sub, name = subcategory(conn)
    return label(tid, "Food & Dining", source="manual", subcategory=name, category_id=food, subcategory_id=sub)


# --- 1: no pair label without its link ----------------------------------------------------


def paired(conn):
    edit(conn, lambda c: link_pair(c, "t2", "u1"))


def test_a_purged_partner_takes_the_change_about_the_pair_with_it():
    conn = ledger()
    paired(conn)
    change = edit(conn, lambda c: unpair(c, "t2"))
    with write_transaction(conn):
        statement_bin.move_to_bin(conn, "s2", account_label="H", span="O")
    conn.execute("UPDATE statement_bin SET deleted_at = datetime('now', '-31 days')")
    statement_bin.purge_expired(conn)
    conn.commit()
    assert isinstance(attempt(conn, change), ActionError)
    assert row(conn, "t2") is None
    assert one(conn, "SELECT COUNT(*) FROM change_log WHERE transaction_id = 't2' AND change_set_id = ?", change) == 0


def test_a_pair_label_is_never_restored_without_its_link():
    conn = ledger()
    paired(conn)
    change = edit(conn, lambda c: unpair(c, "t2"))
    conn.execute("DELETE FROM change_log WHERE table_name = 'transaction_links' AND change_set_id = ?", (change,))
    conn.commit()
    assert isinstance(attempt(conn, change), ActionError)
    assert row(conn, "t2") is None


# --- 2: a subcategory's text follows its id -------------------------------------------------


def test_a_move_undone_after_a_rename_takes_the_new_name():
    conn = ledger()
    _, sub, _ = subcategory(conn)
    edit(conn, sql(food_label(conn, "t1")))
    move = edit(conn, sql(
        "UPDATE annotations SET category = 'Travel', subcategory = NULL, subcategory_id = NULL, "
        "category_id = (SELECT id FROM categories WHERE name = 'Travel')"))
    edit(conn, lambda c: rename_subcategory(c, sub, "Renamed"))
    attempt(conn, move)
    assert row(conn)[:2] == ("Food & Dining", "Renamed") and names_agree(conn)


def test_a_rename_undone_after_others_used_the_new_name():
    conn = ledger()
    _, sub, name = subcategory(conn)
    edit(conn, sql(food_label(conn, "t1")))
    rename = edit(conn, lambda c: rename_subcategory(c, sub, "Renamed"))
    food = category_id(conn, "Food & Dining")
    edit(conn, sql(label("t2", "Food & Dining", source="manual", subcategory="Renamed", category_id=food,
                         subcategory_id=sub)))
    changes.undo(conn, rename)
    assert [row(conn, t)[1] for t in ("t1", "t2")] == [name, name] and names_agree(conn)


def test_a_rename_undone_after_a_label_was_edited():
    conn = ledger()
    _, sub, name = subcategory(conn)
    edit(conn, sql(food_label(conn, "t1")))
    rename = edit(conn, lambda c: rename_subcategory(c, sub, "Renamed"))
    later = edit(conn, sql("UPDATE annotations SET confidence = 0.9"))
    changes.undo(conn, rename)
    assert row(conn)[1] == name and names_agree(conn)
    assert changes.undo(conn, later).left == []  # the name it was given is not an edit of its own
    assert names_agree(conn)


# --- 3: follow-up work merges its own columns only ------------------------------------------


class _Meanwhile:
    """Another change lands between the edit and its follow-up."""

    class Input(registry.ActionInput):
        pass

    class Output(BaseModel):
        pass

    @staticmethod
    def apply(conn, inp, change):
        conn.execute("UPDATE annotations SET category = 'Travel', source = 'manual'")
        conn.execute(COUNT)
        return _Meanwhile.Output()

    @staticmethod
    def follow_up(conn, inp, out, change):
        edit(conn, sql("UPDATE annotations SET merchant = 'Mine'", COUNT, COUNT))
        with write_transaction(conn), change.extend(conn):
            conn.execute("UPDATE annotations SET tags = '[\"x\"]'")
            conn.execute(COUNT)


def test_follow_up_work_does_not_take_over_another_edit():
    conn = ledger()
    conn.execute(*label("t1", "Shopping"))
    conn.commit()
    registry.action(name="test_meanwhile", effect="write", summary="x")(_Meanwhile)
    try:
        change = changes.apply_now(conn, "test_meanwhile", {})[1]
        changes.undo(conn, change)
    finally:
        del registry._registry["test_meanwhile"]
    found = conn.execute("SELECT category, merchant, tags FROM annotations").fetchone()
    assert tuple(found) == ("Shopping", "Mine", "[]")
    assert one(conn, "SELECT confirmed FROM feedback_stats") == 2  # the other change's two


# --- 4: a handed-on unit moves as one ---------------------------------------------------------


def decided(conn, *tids, category="Shopping"):
    marks = ",".join(f"'{t}'" for t in tids)
    return followed(conn, edit(conn, sql(
        f"DELETE FROM annotations WHERE transaction_id IN ({marks})",
        *[label(t, category, source="learned_rule") for t in tids])))


def test_an_unpair_whose_labels_were_decided_again_hands_on_the_link_too():
    conn = ledger()
    paired(conn)
    start = dump(conn)
    unpairing = edit(conn, lambda c: unpair(c, "t2"))
    later = decided(conn, "t2", "u1")
    done = changes.undo(conn, unpairing)
    assert (done.handed_on, done.left, links(conn)) == (2, [], 0)
    assert changes.undo(conn, later).left == []
    after = dump(conn)
    for table in ("transaction_links", "transfer_unpaired"):
        assert after[table] == start[table]
    assert [a["category"] for a in after["annotations"]] == ["Self Transfers"] * 2


def test_an_unpair_with_one_side_decided_again_is_left_whole():
    conn = ledger()
    paired(conn)
    unpairing = edit(conn, lambda c: unpair(c, "t2"))
    decided(conn, "t2")
    before = dump(conn)
    assert isinstance(attempt(conn, unpairing), ActionError)
    assert dump(conn) == before


def test_no_transfer_is_restored_over_another_label():
    conn = ledger()
    paired(conn)
    unpairing = edit(conn, lambda c: unpair(c, "t2"))
    for tid in ("t2", "u1"):  # labelled by a sort, which no change records
        conn.execute(*label(tid, "Shopping", source="learned_rule"))
    conn.execute("DELETE FROM change_log WHERE table_name = 'annotations' AND change_set_id = ?", (unpairing,))
    conn.commit()
    assert isinstance(attempt(conn, unpairing), ActionError)
    assert links(conn) == 0


@pytest.mark.parametrize("before", [[label("t2", "Shopping")], []])
def test_no_other_label_is_restored_onto_a_transaction_in_a_transfer(before):
    conn = ledger()
    for statement in before:
        conn.execute(*statement)
    conn.commit()
    change = edit(conn, sql("DELETE FROM annotations", label("t2", "Self Transfers", source="manual")))
    conn.execute("INSERT INTO transaction_links (id, txn_a, txn_b, link_type) VALUES ('l', 't2', 'u1', 'transfer')")
    conn.commit()
    assert isinstance(attempt(conn, change), ActionError)
    assert row(conn, "t2")[0] == "Self Transfers"


# --- 5: an action cannot end the transaction ----------------------------------------------------


def _triggers(conn):
    return one(conn, "SELECT COUNT(*) FROM sqlite_temp_master WHERE type = 'trigger'")


def _commit(c):
    c.commit()


def _rollback(c):
    c.rollback()


def _statement(c):
    c.execute("COMMIT")


def _script(c):
    c.executescript("SELECT 1")


def _swallowed(c):
    try:
        c.commit()
    except sqlite3.DatabaseError:
        pass


@pytest.mark.parametrize("end", [_commit, _rollback, _statement, _script, _swallowed])
def test_ending_the_transaction_inside_a_change_is_stopped_before_it_happens(end):
    conn = ledger()
    conn.execute("BEGIN")
    conn.execute("COMMIT")  # a prepared COMMIT already in the statement cache

    def step(c):
        c.execute("UPDATE transactions SET user_note = 'half' WHERE id = 't1'")
        end(c)
        c.execute("UPDATE transactions SET user_note = 'two' WHERE id = 't2'")

    with pytest.raises(RecorderError, match="transaction"):
        edit(conn, step)
    assert not conn.in_transaction and _triggers(conn) == 0
    assert one(conn, "SELECT COUNT(*) FROM transactions WHERE user_note IS NOT NULL") == 0
    assert one(conn, "SELECT COUNT(*) FROM change_sets") == 0
    # and the connection commits and rolls back as before
    conn.execute("UPDATE transactions SET user_note = 'x' WHERE id = 't1'")
    conn.commit()
    assert edit(conn, sql("UPDATE transactions SET user_note = 'y' WHERE id = 't1'"))


# --- 6: an open cursor ------------------------------------------------------------------------


def test_a_change_works_while_a_cursor_is_open():
    conn = ledger()
    kept = []

    def step(note):
        def run(c):
            cursor = c.execute("SELECT * FROM transactions")
            cursor.fetchone()
            kept.append(cursor)
            c.execute("UPDATE transactions SET user_note = ? WHERE id = 't1'", (note,))
        return run

    assert edit(conn, step("a")) and edit(conn, step("b"))
    open_read = conn.execute("SELECT * FROM transactions")
    open_read.fetchone()
    assert edit(conn, sql("UPDATE transactions SET user_note = 'c' WHERE id = 't1'"))
    assert _triggers(conn) == 0


# --- 7: the bin counts as use ---------------------------------------------------------------------


def test_a_category_only_a_binned_statement_uses_is_not_removed():
    conn = ledger()
    added = edit(conn, lambda c: add_category(c, "Boats"))
    edit(conn, sql(label("t1", "Boats", source="manual", category_id=category_id(conn, "Boats"))))
    with write_transaction(conn):
        statement_bin.move_to_bin(conn, "s1", account_label="H", span="O")
    refusal = attempt(conn, added)
    assert isinstance(refusal, ActionError) and "used now" in refusal.message
    with write_transaction(conn):
        statement_bin.put_back(conn, "s1")


# --- 8: protections that could be deleted unnoticed -------------------------------------------


def test_the_two_sides_of_a_pair_the_change_did_not_touch_are_one_unit():
    conn = ledger()
    paired(conn)
    change = edit(conn, sql("UPDATE annotations SET tags = '[\"a\"]'"))
    conn.execute("UPDATE annotations SET tags = '[\"b\"]' WHERE transaction_id = 'u1'")
    conn.commit()
    assert isinstance(attempt(conn, change), ActionError)
    assert one(conn, "SELECT tags FROM annotations WHERE transaction_id = 't2'") == '["a"]'


def test_a_category_name_taken_since_is_not_doubled():
    conn = ledger()
    edit(conn, sql("INSERT INTO categories (id, name) VALUES ('c', 'Boats')"))
    removal = edit(conn, sql("DELETE FROM categories WHERE id = 'c'"))
    conn.execute("INSERT INTO categories (id, name) VALUES ('d', 'BOATS')")
    conn.commit()
    assert isinstance(attempt(conn, removal), ActionError)


def test_moving_a_statement_back_is_refused_when_it_puts_a_transfer_in_one_account():
    conn = ledger()
    conn.execute("UPDATE statements SET account_id = 'a1' WHERE id = 's2'")
    conn.commit()
    move = edit(conn, sql("UPDATE statements SET account_id = 'a2' WHERE id = 's2'"))
    conn.execute("INSERT INTO transaction_links (id, txn_a, txn_b, link_type) VALUES ('l', 't2', 'u1', 'transfer')")
    conn.commit()
    assert isinstance(attempt(conn, move), ActionError)
    assert one(conn, "SELECT account_id FROM statements WHERE id = 's2'") == "a2"


# --- 9: a later edit stays ------------------------------------------------------------------------


def test_a_later_edit_that_chose_the_same_value_again_stays():
    conn = ledger()
    conn.execute(*label("t1", "Shopping"))
    conn.commit()

    def move(category):
        return edit(conn, sql(f"UPDATE annotations SET category = '{category}', source = 'manual'"))

    made = [move("Travel"), move("Health"), move("Travel")]
    assert isinstance(attempt(conn, made[0]), ActionError)
    assert row(conn)[0] == "Travel"
    for change in reversed(made):
        assert changes.undo(conn, change).left == []
    assert row(conn)[0] == "Shopping"


# --- 10: counters of what stayed --------------------------------------------------------------------


def test_a_partial_undo_keeps_the_count_of_what_it_left():
    conn = ledger()
    for tid in ("t1", "t2", "t3"):
        conn.execute(*label(tid, "Shopping"))
    conn.commit()
    change = edit(conn, sql("UPDATE annotations SET source = 'manual'", COUNT, COUNT, COUNT))
    edit(conn, sql("UPDATE annotations SET category = 'Travel' WHERE transaction_id != 't1'"))
    changes.undo(conn, change)
    assert one(conn, "SELECT confirmed FROM feedback_stats") == 2


# --- 11: a restored transaction keeps its place --------------------------------------------------


def balance_ledger():
    conn = ledger()
    conn.execute("DELETE FROM transactions WHERE statement_id = 's1'")
    for n, (amount, balance) in enumerate([(10, 90), (20, 70), (30, 40)]):
        conn.execute(
            "INSERT INTO transactions (id, statement_id, txn_date, amount, debit_credit, raw_description, "
            "running_balance) VALUES (?, 's1', '2026-10-01', ?, 'debit', 'x', ?)", (f"b{n}", amount, balance))
    conn.commit()
    return conn


def test_a_transaction_put_back_keeps_its_place_in_the_statement():
    conn = balance_ledger()
    before = statement_balance_checks(conn, "s1")
    removal = edit(conn, lambda c: delete_payments(c, ["b1"]))
    changes.undo(conn, removal)
    assert statement_balance_checks(conn, "s1") == before


def test_a_place_taken_since_gets_a_new_one():
    conn = balance_ledger()
    place = one(conn, "SELECT rowid FROM transactions WHERE id = 'b1'")
    removal = edit(conn, lambda c: delete_payments(c, ["b1"]))
    conn.execute(
        "INSERT INTO transactions (rowid, id, statement_id, txn_date, amount, debit_credit, raw_description) "
        "VALUES (?, 'other', 's1', '2026-10-01', 1, 'debit', 'y')", (place,))
    conn.commit()
    assert changes.undo(conn, removal).left == []
    assert one(conn, "SELECT COUNT(*) FROM transactions WHERE id = 'b1'") == 1


# --- 12 to 15: what is said, and how long proposals stay --------------------------------------------


def test_restored_counts_things_and_no_counters():
    conn = ledger()
    change = edit(conn, sql(label("t1", "Shopping"), "UPDATE transactions SET user_note = 'x' WHERE id = 't1'",
                            "INSERT INTO people (id, name) VALUES ('p', 'A')", COUNT))
    assert changes.undo(conn, change).restored == 2


def test_facts_say_what_kind_they_are():
    conn = ledger()
    change = edit(conn, sql(
        "UPDATE transactions SET amount = 5, txn_date = '2026-10-09', user_note = 'n' WHERE id = 't1'",
        ("INSERT INTO review_policies (id, kind, max_amount, category_id) "
         "VALUES ('q', 'small_personal_payment', 500, ?)", (category_id(conn, "Shopping"),))))
    found = {f["fact"]: f["kind"] for r in changes.get_change(conn, change)["rows"] for f in r["facts"]}
    assert (found["Amount"], found["Date"], found["Note"], found["Up to"]) == ("money", "date", "words", "money")
    assert [r["name"] for r in changes.get_change(conn, change)["rows"]][-1] == "The rule for small payments to people"


def test_a_moved_statement_shows_both_accounts_even_one_that_is_gone():
    conn = ledger()
    conn.execute("UPDATE accounts SET name = 'Old' WHERE id = 'a1'")
    conn.commit()
    change = edit(conn, sql("UPDATE statements SET account_id = 'a2' WHERE id = 's1'",
                            "DELETE FROM accounts WHERE id = 'a1'"))
    facts = [f for r in changes.get_change(conn, change)["rows"] for f in r["facts"] if f["fact"] == "Account"]
    assert [f["before"] for f in facts] == ["Old"]
    assert facts[0]["after"].endswith("8877") and "9999888877" not in str(facts)


@pytest.mark.parametrize("end", ["cancelled", "stale", "expired"])
def test_an_ended_proposal_is_deleted_a_day_later(end):
    conn = ledger()
    change = changes.propose(conn, "add_note", {"transaction_id": "t1", "note": "x"})[1]
    if end == "cancelled":
        changes.decide(conn, change, False)
    elif end == "stale":
        changes.apply_now(conn, "add_note", {"transaction_id": "t1", "note": "y"})
        with pytest.raises(ActionError):
            changes.decide(conn, change, True)
    else:
        conn.execute("UPDATE change_sets SET expires_at = datetime('now', '-23 hours')")
    changes.prune(conn)
    assert one(conn, "SELECT status FROM change_sets WHERE id = ?", change) == end
    conn.execute("UPDATE change_sets SET decided_at = datetime('now', '-25 hours') WHERE id = ?", (change,))
    changes.prune(conn)
    assert one(conn, "SELECT COUNT(*) FROM change_sets WHERE id = ?", change) == 0


# --- 16 and 18 ------------------------------------------------------------------------------------


def test_a_conflict_is_called_one():
    conn = ledger()
    conn.execute("UPDATE statements SET file_sha256 = id")
    conn.commit()
    swap = edit(conn, sql("UPDATE statements SET file_sha256 = 'x' WHERE id = 's1'",
                          "UPDATE statements SET file_sha256 = 's1' WHERE id = 's2'",
                          "UPDATE statements SET file_sha256 = 's2' WHERE id = 's1'"))
    refusal = attempt(conn, swap)
    assert "conflicts with a later change" in refusal.message and "edited since" not in refusal.message


@pytest.mark.skipif(not hasattr(sqlite3.Connection, "setlimit"), reason="setlimit needs Python 3.11")
def test_nothing_binds_one_value_per_transaction():
    """SQLite before 3.32 allows 999 values in a statement."""
    from finance_copilot.api.routes.statements import reset_statement_data
    from finance_copilot.db.queries.transactions import list_transactions
    from finance_copilot.db.queries.transfers import candidate_pairs

    conn = ledger()
    ids = [f"z{n}" for n in range(1500)]
    conn.executemany(
        "INSERT INTO transactions (id, statement_id, txn_date, amount, debit_credit, raw_description, "
        "counterparty_key) VALUES (?, 's1', '2026-10-01', 1, 'debit', 'x', 'ASHA')", [(i,) for i in ids])
    conn.commit()
    conn.setlimit(sqlite3.SQLITE_LIMIT_VARIABLE_NUMBER, 999)
    change = edit(conn, sql("UPDATE transactions SET user_note = 'n' WHERE statement_id = 's1'"))
    changes.get_change(conn, change)
    edit(conn, sql(("INSERT INTO month_closes (month, summary) VALUES (?, '{}')", ("2026-10",))))
    labels = edit(conn, sql("INSERT INTO annotations (id, transaction_id, category, source) "
                            "SELECT 'a' || id, id, 'Shopping', 'manual' FROM transactions WHERE id = 't3'"))
    assert labels
    conn.execute("DELETE FROM month_closes")
    conn.commit()
    labelled = edit(conn, sql("INSERT INTO annotations (id, transaction_id, category, source) "
                              "SELECT 'a' || id, id, 'Shopping', 'manual' FROM transactions WHERE id LIKE 'z%'"))
    conn.execute("INSERT INTO month_closes (month, summary) VALUES ('2026-10', '{}')")
    conn.commit()
    refusal = attempt(conn, labelled)
    assert isinstance(refusal, ActionError) and "closed" in refusal.message
    conn.execute("DELETE FROM month_closes")
    conn.commit()
    list_transactions(conn, person_token="ASHA")
    candidate_pairs(conn, ids=ids)
    reset_statement_data("s1", conn)
    with write_transaction(conn):
        statement_bin.move_to_bin(conn, "s1", account_label="K", span="O")
    conn.execute("UPDATE statement_bin SET deleted_at = datetime('now', '-31 days')")
    statement_bin.purge_expired(conn)
    conn.commit()
