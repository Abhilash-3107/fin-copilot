"""What an undo must not lose: found by the review of the whole release."""
from __future__ import annotations

import json

import pytest
from changes_helpers import edit, label, ledger, one, sql
from changes_helpers import test_actions as test_actions  # noqa: F401  (fixture)
from test_change_review import attempt

from finance_copilot import changes
from finance_copilot.actions import ActionError
from finance_copilot.db.connection import write_transaction
from finance_copilot.db.queries import statement_bin
from finance_copilot.db.queries.categories import merge_subcategory
from finance_copilot.db.queries.groups import delete_group, update_member
from finance_copilot.db.queries.people import delete_person
from finance_copilot.db.queries.transfers import link_pair

pytestmark = pytest.mark.usefixtures("test_actions")

FOOD, CAFE = "cat_food_dining", "cat_food_cafe"


def rows(conn, query, *params):
    return [tuple(r) for r in conn.execute(query, params)]


def with_subcategory():
    conn = ledger()
    conn.execute("INSERT INTO categories (id, name, parent_id) VALUES ('u_x', 'Chai', ?)", (FOOD,))
    conn.execute(*label("t1", "Food & Dining", "manual", 1.0, category_id=FOOD, subcategory="Chai",
                        subcategory_id="u_x", tags='["mine"]'))
    conn.execute("INSERT INTO user_rules (id, pattern, category_id, subcategory_id) VALUES ('r', 'x', ?, 'u_x')",
                 (FOOD,))
    conn.execute("INSERT INTO review_policies (id, kind, max_amount, category_id, subcategory_id) "
                 "VALUES ('p', 'small_personal_payment', 200, ?, 'u_x')", (FOOD,))
    conn.commit()
    return conn


def merge(conn):
    return edit(conn, lambda c: merge_subcategory(c, "u_x", CAFE))


# --- 1: a subcategory merged away since -----------------------------------------------------

LABEL = "SELECT category, subcategory, subcategory_id, source, tags FROM annotations WHERE transaction_id = 't1'"
AS_WORDS = [("Food & Dining", "Chai", None, "manual", '["mine"]')]


def test_a_removed_label_comes_back_in_words_when_its_subcategory_is_gone():
    conn = with_subcategory()
    start_over = edit(conn, sql("DELETE FROM annotations"))
    merge(conn)
    assert changes.undo(conn, start_over).left == []
    assert rows(conn, LABEL) == AS_WORDS


def test_a_relabelled_payment_goes_back_to_words_when_its_subcategory_is_gone():
    conn = with_subcategory()
    relabel = edit(conn, sql(
        "UPDATE annotations SET category = 'Travel', subcategory = NULL, subcategory_id = NULL, "
        "category_id = (SELECT id FROM categories WHERE name = 'Travel')"))
    merge(conn)
    assert changes.undo(conn, relabel).left == []
    assert rows(conn, LABEL) == AS_WORDS


@pytest.mark.parametrize("table", ["user_rules", "review_policies"])
def test_a_removed_rule_comes_back_without_a_subcategory_that_is_gone(table):
    conn = with_subcategory()
    removed = edit(conn, sql(f"DELETE FROM {table}"))
    merge(conn)
    assert changes.undo(conn, removed).left == []
    assert rows(conn, f"SELECT category_id, subcategory_id FROM {table}") == [(FOOD, None)]


def test_a_category_a_removed_row_would_need_is_not_removed():
    conn = ledger()
    added = edit(conn, sql("INSERT INTO categories (id, name) VALUES ('u_top', 'Pets')"))
    edit(conn, sql(label("t1", "Pets", "manual", 1.0, category_id="u_top")))
    start_over = edit(conn, sql("DELETE FROM annotations"))
    refused = attempt(conn, added)
    assert isinstance(refused, ActionError) and "used now" in refused.message
    changes.undo(conn, start_over)
    assert rows(conn, "SELECT category_id FROM annotations") == [("u_top",)]


# --- 2: a person removed since ----------------------------------------------------------------

MEMBERS = "SELECT transaction_id, people FROM transaction_group_members ORDER BY 1"


def grouped():
    conn = ledger()
    conn.execute("INSERT INTO people (id, name) VALUES ('p1', 'Asha'), ('p2', 'Ravi')")
    conn.execute("INSERT INTO transaction_groups (id, name) VALUES ('g1', 'Goa')")
    conn.execute("INSERT INTO transaction_group_members (group_id, transaction_id, role, people) VALUES "
                 "('g1', 't1', 'paid', '[\"p1\", \"p2\"]'), ('g1', 't3', 'paid', '[\"p1\"]')")
    conn.commit()
    return conn


def people_of(conn):
    return [(tid, json.loads(people)) for tid, people in rows(conn, MEMBERS)]


AS_BEFORE = [("t1", ["p1", "p2"]), ("t3", ["p1"])]


def test_a_deleted_group_comes_back_with_the_name_of_a_person_removed_since():
    conn = grouped()
    group = edit(conn, lambda c: delete_group(c, "g1"))
    person = edit(conn, lambda c: delete_person(c, "p1"))
    assert changes.undo(conn, group).left == []
    assert people_of(conn) == [("t1", ["Asha", "p2"]), ("t3", ["Asha"])]
    assert changes.undo(conn, person).left == []
    assert people_of(conn) == AS_BEFORE


@pytest.mark.parametrize("order", [(0, 1), (1, 0)])
def test_two_people_removed_since_are_linked_again_by_undoing_both(order):
    conn = grouped()
    group = edit(conn, lambda c: delete_group(c, "g1"))
    people = [edit(conn, lambda c, who=who: delete_person(c, who)) for who in ("p1", "p2")]
    assert changes.undo(conn, group).left == []
    assert people_of(conn) == [("t1", ["Asha", "Ravi"]), ("t3", ["Asha"])]
    for index in order:
        changes.undo(conn, people[index])
    assert people_of(conn) == AS_BEFORE


def test_a_member_change_is_undone_with_the_name_of_a_person_removed_since():
    conn = grouped()
    cleared = edit(conn, lambda c: update_member(c, "g1", "t3", [], None, None, None))
    edit(conn, lambda c: delete_person(c, "p1"))
    assert changes.undo(conn, cleared).left == []
    assert dict(people_of(conn))["t3"] == ["Asha"]


def test_the_name_stays_when_the_person_went_with_an_undo():
    conn = grouped()
    added = edit(conn, sql("INSERT INTO people (id, name) VALUES ('p3', 'Meera')"))
    conn.execute("UPDATE transaction_group_members SET people = '[\"p3\"]' WHERE transaction_id = 't3'")
    conn.commit()
    group = edit(conn, lambda c: delete_group(c, "g1"))
    assert changes.undo(conn, added).left == []
    assert changes.undo(conn, group).left == []
    assert dict(people_of(conn))["t3"] == ["Meera"]


# --- 4: what a put-back could not bring back ---------------------------------------------------


def deleted_side_of_a_pair():
    conn = ledger()
    with write_transaction(conn):
        link_pair(conn, "t2", "u1")
    change = changes.apply_now(conn, "delete_statement", {"statement_id": "s1"})[1]
    return conn, change


@pytest.fixture
def no_restore_points(monkeypatch):
    monkeypatch.setattr("finance_copilot.actions.write_statements.create_restore_point", lambda *a, **kw: None)


def test_a_pair_that_cannot_be_made_again_is_named(no_restore_points):
    conn, change = deleted_side_of_a_pair()
    edit(conn, sql(label("u1", "Shopping", "manual", 1.0)))
    done = changes.undo(conn, change)
    assert [(left["transaction_id"], left["why"]) for left in done.left] == [("t2", "not paired again")]
    assert done.left[0]["name"]


def test_a_pair_whose_other_side_is_gone_for_good_is_named(no_restore_points):
    conn, change = deleted_side_of_a_pair()
    conn.execute("DELETE FROM annotations WHERE transaction_id = 'u1'")
    conn.execute("DELETE FROM transactions WHERE id = 'u1'")
    conn.commit()
    assert [left["transaction_id"] for left in changes.undo(conn, change).left] == ["t2"]


def test_a_pair_that_comes_back_is_not_named(no_restore_points):
    conn, change = deleted_side_of_a_pair()
    assert changes.undo(conn, change).left == []


# --- 5: an edit of a transaction that is still there stays listed --------------------------------


def purge(conn, statement_id):
    with write_transaction(conn):
        statement_bin.move_to_bin(conn, statement_id, account_label="H", span="O")
    conn.execute("UPDATE statement_bin SET deleted_at = datetime('now', '-31 days')")
    statement_bin.purge_expired(conn)
    conn.commit()


def listed(conn):
    return {change["id"] for change in changes.list_changes(conn)}


def test_an_edit_of_the_partner_of_a_purged_transaction_stays_listed():
    conn = ledger()
    edit(conn, lambda c: link_pair(c, "t2", "u1"))
    relabel = edit(conn, lambda c: sql(
        "DELETE FROM transaction_links",
        "UPDATE annotations SET category = 'Shopping', source = 'manual' WHERE transaction_id = 't2'",
        "DELETE FROM annotations WHERE transaction_id = 'u1'")(c))
    purge(conn, "s2")
    assert relabel in listed(conn)
    assert changes.get_change(conn, relabel)["transactions"] == 1
    assert [row["transaction_id"] for row in changes.get_change(conn, relabel)["rows"]] == ["t2"]


def test_a_note_on_the_partner_of_a_purged_transaction_is_still_undone():
    conn = ledger()
    both = edit(conn, sql(
        "UPDATE transactions SET user_note = 'n' WHERE id IN ('t2', 'u1')",
        "INSERT INTO transaction_links (id, txn_a, txn_b, link_type) VALUES ('l', 't2', 'u1', 'refund')"))
    purge(conn, "s2")
    assert changes.undo(conn, both).left == []
    assert one(conn, "SELECT user_note FROM transactions WHERE id = 't2'") is None


def test_a_change_with_nothing_left_is_neither_listed_nor_found_and_says_nothing():
    conn = ledger()
    gone = edit(conn, sql("UPDATE transactions SET user_note = 'secret' WHERE id = 't1'"))
    purge(conn, "s1")
    assert gone not in listed(conn)
    for ask in (lambda: changes.get_change(conn, gone), lambda: changes.undo(conn, gone)):
        with pytest.raises(ActionError) as error:
            ask()
        assert error.value.code == "not_found"
    kept = one(conn, "SELECT input_json || summary || COALESCE(remember_json, '') FROM change_sets WHERE id = ?", gone)
    assert "secret" not in kept and "t1" not in kept


# --- 3: a move that removes copies saves a restore point ----------------------------------------


@pytest.mark.parametrize("own_rows", [0, 1])
def test_a_move_that_finds_copies_saves_a_restore_point(monkeypatch, own_rows):
    saved: list[str] = []
    monkeypatch.setattr("finance_copilot.actions.write_statements.create_restore_point",
                        lambda conn, **kw: saved.append(kw["reason"]))
    conn = ledger()
    conn.execute("INSERT INTO statements (id, bank_name, parser_version, statement_month, account_id) "
                 "VALUES ('s3', 'hdfc', '1', '2026-10', 'a2')")
    for index, (amount, text) in enumerate([(100.1, "SHOP ONE"), (7.0, "ONLY HERE")][:1 + own_rows]):
        conn.execute(
            "INSERT INTO transactions (id, statement_id, txn_date, amount, debit_credit, raw_description) "
            "VALUES (?, 's3', '2026-10-05', ?, 'debit', ?)", (f"c{index}", amount, text))
    conn.commit()
    out, _ = changes.apply_now(conn, "move_statement", {"statement_id": "s3", "account_id": "a1"})
    assert out.rows_already_there == 1
    assert saved == ["move_statement"]


def test_a_move_that_finds_no_copies_saves_none(monkeypatch):
    saved: list[str] = []
    monkeypatch.setattr("finance_copilot.actions.write_statements.create_restore_point",
                        lambda conn, **kw: saved.append(kw["reason"]))
    changes.apply_now(ledger(), "move_statement", {"statement_id": "s2", "account_id": "a1"})
    assert saved == []


# --- 7: what an undo of a rule decides again is said ------------------------------------------


@pytest.mark.parametrize("action", ["create_policy", "apply_rule"])
def test_undoing_a_rule_says_what_was_categorised_again(monkeypatch, action):
    def decided(conn, ids, **kw):
        return [{"transaction_id": "t3", "resolved": True}] if kw["reason"] in ("policy", "undo") else []

    monkeypatch.setattr("finance_copilot.pipeline.annotate.reevaluate_machine_labels", decided)
    monkeypatch.setattr("finance_copilot.pipeline.embed.embed_transactions", lambda conn, ids: 0)
    monkeypatch.setattr("finance_copilot.pipeline.annotate.reevaluate_after_undo",
                        lambda conn, *a: decided(conn, [], reason="undo"))
    conn = ledger()
    if action == "create_policy":
        data = {"max_amount": 100, "category": "Travel"}
    else:
        conn.execute("INSERT INTO user_rules (id, pattern, category_id) VALUES ('r', 'shop', ?)", (FOOD,))
        conn.commit()
        data = {"rule_id": "r"}
    change = changes.apply_now(conn, action, data)[1]
    done = changes.undo(conn, change)
    assert [c["transaction_id"] for c in done.extra["reevaluated"]] == ["t3"]
    assert done.extra["reevaluation_failed"] is False


# --- a link that waits for the removal to be undone -----------------------------------------------


def dumped(conn):
    return {
        "annotations": rows(conn, "SELECT transaction_id, category, category_id, subcategory, subcategory_id, "
                                  "source, tags FROM annotations ORDER BY transaction_id"),
        "user_rules": rows(conn, "SELECT id, category_id, subcategory_id FROM user_rules ORDER BY id"),
        "review_policies": rows(conn, "SELECT id, category_id, subcategory_id FROM review_policies ORDER BY id"),
    }


def members(conn):
    return rows(conn, "SELECT group_id, transaction_id, role, people FROM transaction_group_members "
                      "ORDER BY group_id, transaction_id")


@pytest.mark.parametrize("removed", [
    "DELETE FROM annotations",
    "UPDATE annotations SET category = 'Travel', subcategory = NULL, subcategory_id = NULL, "
    "category_id = (SELECT id FROM categories WHERE name = 'Travel')",
    "DELETE FROM user_rules",
    "DELETE FROM review_policies",
])
def test_undoing_the_merge_afterwards_links_the_subcategory_again(removed):
    conn = with_subcategory()
    before = dumped(conn)
    first = edit(conn, sql(removed))
    merged = merge(conn)
    changes.undo(conn, first)
    changes.undo(conn, merged)
    assert dumped(conn) == before


def test_undoing_the_merge_after_a_put_back_links_the_subcategory_again(no_restore_points):
    conn = with_subcategory()
    before = dumped(conn)
    deleted = changes.apply_now(conn, "delete_statement", {"statement_id": "s1"})[1]
    merged = merge(conn)
    changes.undo(conn, deleted)
    changes.undo(conn, merged)
    assert rows(conn, LABEL) == [("Food & Dining", "Chai", "u_x", "manual", '["mine"]')]
    assert dumped(conn)["user_rules"] == before["user_rules"]


def test_undoing_the_group_delete_after_a_put_back_brings_its_members_back(no_restore_points):
    conn = grouped()
    before = members(conn)
    deleted = changes.apply_now(conn, "delete_statement", {"statement_id": "s1"})[1]
    group = edit(conn, lambda c: delete_group(c, "g1"))
    changes.undo(conn, deleted)
    changes.undo(conn, group)
    assert members(conn) == before


@pytest.mark.parametrize("merged_away", [False, True])
def test_a_pair_label_comes_back_under_its_subcategory_as_it_is_now(no_restore_points, merged_away):
    conn = ledger()
    self_id = conn.execute("SELECT id FROM categories WHERE name = 'Self Transfers'").fetchone()[0]
    conn.execute("INSERT INTO categories (id, name, parent_id) VALUES ('u_s', 'Mine', ?), ('u_t', 'Other', ?)",
                 (self_id, self_id))
    conn.commit()
    with write_transaction(conn):
        link_pair(conn, "t2", "u1")
    conn.execute("UPDATE annotations SET subcategory = 'Mine', subcategory_id = 'u_s'")
    conn.commit()
    change = changes.apply_now(conn, "delete_statement", {"statement_id": "s1"})[1]
    if merged_away:
        merged = edit(conn, lambda c: merge_subcategory(c, "u_s", "u_t"))
    else:
        edit(conn, sql("UPDATE categories SET name = 'Renamed' WHERE id = 'u_s'",
                       "UPDATE annotations SET subcategory = 'Renamed' WHERE subcategory_id = 'u_s'"))
    assert changes.undo(conn, change).left == []
    if merged_away:
        changes.undo(conn, merged)
    name = "Mine" if merged_away else "Renamed"
    assert rows(conn, "SELECT transaction_id, subcategory, subcategory_id FROM annotations "
                      "ORDER BY transaction_id") == [("t2", name, "u_s"), ("u1", name, "u_s")]


def test_a_pair_taken_back_gives_its_label_back_in_words_when_the_subcategory_is_gone(no_restore_points):
    conn = ledger()
    conn.execute("INSERT INTO categories (id, name, parent_id) VALUES ('u_x', 'Chai', ?)", (FOOD,))
    conn.execute(*label("t2", "Food & Dining", "llm", 0.5, category_id=FOOD, subcategory="Chai", subcategory_id="u_x"))
    conn.commit()
    contents = {"ids": ["t2", "u1"], "before": [
        {"annotation": dict(conn.execute("SELECT * FROM annotations WHERE transaction_id = 't2'").fetchone()),
         "snoozed_at": None},
        {"annotation": None, "snoozed_at": None}]}
    with write_transaction(conn):
        link_pair(conn, "t2", "u1")
    conn.execute("UPDATE annotations SET source = 'pair'")
    merge_subcategory(conn, "u_x", CAFE)
    with write_transaction(conn):
        statement_bin._take_back_pairs(conn, [contents])
    assert rows(conn, "SELECT subcategory, subcategory_id FROM annotations") == [("Chai", None)]


# --- an undo that touched neither the subcategory nor the people hands nothing over ---------


def test_an_undone_tag_edit_leaves_the_merge_whole():
    conn = with_subcategory()
    before = rows(conn, LABEL)
    tags = edit(conn, sql("UPDATE annotations SET tags = '[\"new\"]'"))
    merged = merge(conn)
    assert changes.undo(conn, tags).left == []
    assert changes.undo(conn, merged).left == []
    assert rows(conn, LABEL) == before


@pytest.mark.parametrize(("table", "column"), [("user_rules", "enabled = 0"), ("review_policies", "max_amount = 9")])
def test_an_undone_rule_edit_leaves_the_merge_whole(table, column):
    conn = with_subcategory()
    changed = edit(conn, sql(f"UPDATE {table} SET {column}"))
    merged = merge(conn)
    assert changes.undo(conn, changed).left == []
    assert changes.undo(conn, merged).left == []
    assert rows(conn, f"SELECT subcategory_id FROM {table}") == [("u_x",)]


def test_an_undone_role_leaves_the_removal_of_a_person_whole():
    conn = grouped()
    role = edit(conn, sql("UPDATE transaction_group_members SET role = 'received' WHERE transaction_id = 't3'"))
    edit(conn, lambda c: update_member(c, "g1", "t3", ["p1", "p2"], None, None, None))
    removed = edit(conn, lambda c: delete_person(c, "p1"))
    changes.undo(conn, role)
    assert changes.undo(conn, removed).left == []
    assert dict(people_of(conn))["t3"] == ["p1", "p2"]


def test_a_member_comes_back_under_the_name_a_person_had_not_one_since_undone():
    conn = grouped()
    added = edit(conn, sql("INSERT INTO people (id, name) VALUES ('p3', 'Meera')"))
    changes.undo(conn, edit(conn, sql("UPDATE people SET name = 'Typo' WHERE id = 'p3'")))
    conn.execute("UPDATE transaction_group_members SET people = '[\"p3\"]' WHERE transaction_id = 't3'")
    conn.commit()
    group = edit(conn, lambda c: delete_group(c, "g1"))
    changes.undo(conn, added)
    changes.undo(conn, group)
    assert dict(people_of(conn))["t3"] == ["Meera"]


def test_a_group_waits_for_the_deleted_statement_its_transactions_are_in(no_restore_points):
    conn = grouped()
    conn.execute("INSERT INTO transaction_group_members (group_id, transaction_id, role) VALUES ('g1', 'u1', 'paid')")
    conn.commit()
    before = rows(conn, "SELECT * FROM transaction_group_members ORDER BY transaction_id")
    group = edit(conn, lambda c: delete_group(c, "g1"))
    statement = changes.apply_now(conn, "delete_statement", {"statement_id": "s1"})[1]
    with pytest.raises(ActionError) as refused:
        changes.undo(conn, group)
    assert refused.value.message == (
        "Some of this is in a statement you deleted. Put the statement back first, then undo this.")
    assert rows(conn, "SELECT id FROM transaction_groups") == []
    changes.undo(conn, statement)
    assert changes.undo(conn, group).left == []
    assert rows(conn, "SELECT * FROM transaction_group_members ORDER BY transaction_id") == before
