"""Standing permissions: what they cover, and that nothing else is covered."""
from __future__ import annotations

import pytest
from approval_helpers import payee_ledger
from changes_helpers import category_id, label, one

from finance_copilot import changes
from finance_copilot.actions import ActionError, actions
from finance_copilot.changes import permissions, store

AGENT = "mcp:Claude Code"


@pytest.fixture
def conn(tmp_path, monkeypatch):
    from finance_copilot.config import settings

    path = str(tmp_path / "finance.db")
    monkeypatch.setattr(settings, "db_path", path)
    conn = payee_ledger(path, extra=(("v1", "SHOP ONE", "SHOP ONE"), ("w1", "OTHER", "SHOP TWO")))
    yield conn
    conn.close()


def made(conn, name, data):
    return changes.apply_now(conn, name, data)[0]


def fits(conn, name, data) -> bool:
    """Would a standing permission for `name` cover this proposal?"""
    change = changes.propose(conn, name, data, actor=AGENT)[1]
    assert change, f"{name} {data} changes nothing"
    return permissions.fits(conn, name, store.entries_of(conn, change))


def put(*ids):
    return {"transaction_ids": list(ids), "values": {"category": "Shopping"}}


def seen(*ids):
    return {"items": [{"transaction_id": t, "category": "Travel"} for t in ids]}


def test_labels_by_payee(conn):
    assert fits(conn, "set_category", put("t1", "v1"))
    assert not fits(conn, "set_category", put("t1", "t3"))
    for tid in ("t1", "v1", "t3"):
        conn.execute(*label(tid, "Travel"))
    conn.commit()
    assert fits(conn, "confirm_guess", seen("t1", "v1"))
    assert not fits(conn, "confirm_guess", seen("t1", "t3"))
    assert fits(conn, "set_tags", {"transaction_id": "t1", "tags": ["a"]})


def test_one_transaction_words(conn):
    assert fits(conn, "add_note", {"transaction_id": "t1", "note": "x"})
    assert fits(conn, "rename_transaction", {"transaction_id": "t1", "name": "x"})
    assert fits(conn, "rename_payee", {"transaction_id": "t1", "name": "x"})
    assert fits(conn, "skip_item", {"transaction_id": "t1"})
    assert fits(conn, "forget_payee", {"counterparty_key": "SHOP ONE", "direction": "debit"})


def test_transfers_between_two_payees_ask(conn):
    pair = {"transaction_id": "t2", "with_transaction_id": "u1"}
    assert fits(conn, "pair_movements", pair)  # the two sides are one payee here
    made(conn, "pair_movements", pair)
    assert fits(conn, "unpair_movements", {"transaction_id": "t2"})
    made(conn, "unpair_movements", {"transaction_id": "t2"})
    conn.execute("UPDATE transactions SET counterparty_key = 'ELSE' WHERE id = 'u1'")
    conn.commit()
    assert not fits(conn, "pair_movements", pair)


def test_people(conn):
    assert fits(conn, "add_person", {"name": "Asha"})
    one_ = made(conn, "add_person", {"name": "Ravi"}).person_id
    two = made(conn, "add_person", {"name": "Meena"}).person_id
    assert fits(conn, "update_person", {"person_id": one_, "name": "Ravi K"})
    assert fits(conn, "delete_person", {"person_id": two})
    group = made(conn, "create_group", {"name": "Goa"}).group_id
    for tid in ("t1", "t3"):
        made(conn, "add_to_group", {"group_id": group, "transaction_id": tid, "people": [one_]})
    assert not fits(conn, "delete_person", {"person_id": one_})


def test_groups(conn):
    person = made(conn, "add_person", {"name": "Asha"}).person_id
    assert fits(conn, "create_group", {"name": "Trip"})
    group = made(conn, "create_group", {"name": "Goa"}).group_id
    assert fits(conn, "update_group", {"group_id": group, "note": "beach"})
    member = {"group_id": group, "transaction_id": "t1"}
    assert fits(conn, "add_to_group", member)
    assert not fits(conn, "add_to_group", {**member, "people": [person]})  # a group and a person
    made(conn, "add_to_group", member)
    assert fits(conn, "update_group_member", {**member, "role": "paid"})
    assert not fits(conn, "update_group_member", {**member, "people": [person]})
    assert fits(conn, "remove_from_group", member)
    assert fits(conn, "delete_group", {"group_id": group})
    made(conn, "add_to_group", {"group_id": group, "transaction_id": "t3"})
    assert not fits(conn, "delete_group", {"group_id": group})


def test_rules_by_how_many_payees_they_match(conn):
    narrow = {"pattern": "shop one", "category": "Shopping"}
    wide = {"pattern": "shop", "category": "Shopping"}
    assert fits(conn, "create_rule", narrow)
    assert not fits(conn, "create_rule", wide)
    rule = made(conn, "create_rule", narrow).rule_id
    assert fits(conn, "update_rule", {"rule_id": rule, "category": "Travel"})
    assert not fits(conn, "update_rule", {"rule_id": rule, "pattern": "shop"})
    assert fits(conn, "delete_rule", {"rule_id": rule})
    other = made(conn, "create_rule", wide).rule_id
    assert not fits(conn, "delete_rule", {"rule_id": other})
    assert not fits(conn, "update_rule", {"rule_id": other, "pattern": "dinner"})  # what it gives up counts


def test_categories_and_accounts(conn):
    parent = category_id(conn, "Shopping")
    assert fits(conn, "create_category", {"name": "Pets"})
    assert fits(conn, "create_subcategory", {"parent_id": parent, "name": "Toys"})
    sub = made(conn, "create_subcategory", {"parent_id": parent, "name": "Games"}).id
    for tid in ("t1", "t3"):
        made(conn, "set_category", {"transaction_ids": [tid], "values": {"category": "Shopping", "subcategory": "Games"}})
    # The name on the labels follows the subcategory: one thing is renamed, not two payees.
    assert fits(conn, "rename_subcategory", {"category_id": sub, "name": "Board games"})
    assert fits(conn, "rename_account", {"account_id": "a1", "name": "Salary"})


def test_every_action_that_may_be_allowed_takes_one_subject_and_not_two(conn):
    """Some of them name one thing in their input; the count is of the rows, whatever they say."""
    def note(tid):
        return store.Entry("transactions", {"id": tid}, {"id": tid, "user_note": None}, {"user_note": "x"})

    def person(pid):
        return store.Entry("people", {"id": pid}, None, {"id": pid, "name": pid})

    allowed = [a.name for a in actions() if a.always]
    assert len(allowed) == 26
    for name in allowed:
        assert permissions.fits(conn, name, [note("t1"), person("p")]), name
        assert not permissions.fits(conn, name, [note("t1"), note("t3")]), name
        assert not permissions.fits(conn, name, [person("p"), person("q")]), name


@pytest.mark.parametrize("table", [
    "people", "transaction_groups", "user_rules", "categories", "accounts", "payee_names"])
def test_two_things_are_never_covered(conn, table):
    key = "counterparty_key" if table == "payee_names" else "id"
    entries = [store.Entry(table, {key: n}, None, {key: n, "pattern": "dinner"}) for n in ("a", "b")]
    assert not permissions.fits(conn, "add_note", entries)
    assert permissions.fits(conn, "add_note", entries[:1])


def test_what_is_never_covered(conn):
    entries = [store.Entry("transactions", {"id": "t1"}, {"id": "t1"}, {})]
    for name in ("delete_statement", "apply_rule", "apply_to_similar", "close_month", "unsnooze", "gone", "run",
                 "list_accounts"):
        assert not permissions.fits(conn, name, entries), name
    for table in ("statements", "month_closes", "a_new_table"):
        assert not permissions.fits(conn, "add_note", [store.Entry(table, {"id": "s1"}, {"id": "s1"}, None)])


def test_a_permission_applies_the_next_one(conn):
    first = changes.propose_or_apply(conn, "add_note", {"transaction_id": "t1", "note": "a"}, actor=AGENT)
    assert first.status == "waiting"
    changes.decide(conn, first.change_id, True, remember="always")
    then = changes.propose_or_apply(conn, "add_note", {"transaction_id": "t3", "note": "b"}, actor="mcp:Codex")
    assert then.status == "applied" and then.output.transaction_id == "t3"
    assert one(conn, "SELECT decided_by FROM change_sets WHERE id = ?", then.change_id) == "permission"
    [found] = permissions.listed(conn)
    assert (found["action"], found["origin"], found["conversation_id"]) == ("add_note", "mcp", None)
    assert found["last_used_at"]
    assert changes.propose_or_apply(conn, "add_note", {"transaction_id": "t3", "note": "b"}, actor=AGENT).status \
        == "unchanged"
    # Another origin, another kind of change and a wider one all still ask.
    assert changes.propose_or_apply(
        conn, "add_note", {"transaction_id": "t1", "note": "c"}, actor="chat").status == "waiting"
    assert changes.propose_or_apply(
        conn, "skip_item", {"transaction_id": "t1"}, actor=AGENT).status == "waiting"
    assert permissions.revoke(conn, found["id"])
    assert changes.propose_or_apply(
        conn, "add_note", {"transaction_id": "t1", "note": "d"}, actor=AGENT).status == "waiting"


def test_a_permission_for_a_conversation(conn):
    ask = {"actor": "chat", "conversation_id": "c1"}
    first = changes.propose_or_apply(conn, "add_note", {"transaction_id": "t1", "note": "a"}, **ask)
    changes.decide(conn, first.change_id, True, remember="conversation")
    assert changes.propose_or_apply(conn, "add_note", {"transaction_id": "t1", "note": "b"}, **ask).status == "applied"
    assert changes.propose_or_apply(
        conn, "add_note", {"transaction_id": "t1", "note": "c"}, actor="chat",
        conversation_id="c2").status == "waiting"


@pytest.mark.parametrize("name,data,remember,actor", [
    ("delete_statement", {"statement_id": "s2"}, "always", AGENT),
    ("set_category", {"transaction_ids": ["t1", "t3"], "values": {"category": "Shopping"}}, "always", AGENT),
    ("add_note", {"transaction_id": "t1", "note": "x"}, "conversation", AGENT),
    ("add_note", {"transaction_id": "t1", "note": "x"}, "conversation", "chat"),  # no conversation
    ("add_note", {"transaction_id": "t1", "note": "x"}, "always", "ui"),
])
def test_a_permission_that_may_not_be_given_is_refused_whole(conn, name, data, remember, actor):
    change = changes.propose(conn, name, data, actor=actor)[1]
    with pytest.raises(ActionError) as refused:
        changes.decide(conn, change, True, remember=remember)
    assert refused.value.code == "invalid_input"
    assert one(conn, "SELECT status FROM change_sets WHERE id = ?", change) == "pending"
    assert permissions.listed(conn) == []


def test_a_row_written_by_hand_covers_nothing_it_may_not(conn):
    for name in ("delete_statement", "a_removed_action"):
        permissions.grant(conn, name, "mcp", None)
    conn.commit()
    assert not permissions.covers(conn, "delete_statement", "mcp", None, [])
    assert not permissions.covers(conn, "a_removed_action", "mcp", None, [])
    out = changes.propose_or_apply(conn, "delete_statement", {"statement_id": "s2"}, actor=AGENT)
    assert out.status == "waiting"


def test_a_covered_change_does_not_count_as_waiting(conn):
    permissions.grant(conn, "add_note", "mcp", None)
    conn.commit()
    for n in range(20):
        changes.propose(conn, "add_person", {"name": f"P{n}"}, actor=AGENT)
    assert changes.propose_or_apply(
        conn, "add_note", {"transaction_id": "t1", "note": "x"}, actor=AGENT).status == "applied"
    with pytest.raises(ActionError, match="waiting"):
        changes.propose_or_apply(conn, "add_person", {"name": "z"}, actor=AGENT)


def test_what_waits(conn):
    changes.propose(conn, "set_category", put("t1", "v1"), actor=AGENT)
    changes.propose(conn, "set_category", put("t1", "t3"), actor="chat", conversation_id="c1")
    first, second = changes.waiting(conn)
    assert first["actor"] == "Claude Code" and first["origin"] == "mcp" and first["tier"] == "change"
    assert (first["count"], first["can_always"], first["can_leave_out"]) == (2, True, True)
    assert (second["actor"], second["can_always"], second["conversation_id"]) == ("Assistant", False, "c1")
    assert first["created_at"] and first["expires_at"] > first["created_at"] and first["summary"]
    assert [w["id"] for w in changes.waiting(conn, origin="chat")] == [second["id"]]
    assert [w["id"] for w in changes.waiting(conn, origin="chat", conversation_id="c1")] == [second["id"]]
    assert changes.waiting(conn, origin="chat", conversation_id="c9") == []
