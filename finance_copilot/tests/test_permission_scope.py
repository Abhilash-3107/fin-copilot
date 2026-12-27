"""Always allow is for the one payee, person, group or rule that was approved, and stays
with it whatever things are called."""
from __future__ import annotations

import pytest
from approval_helpers import allowed_before, payee_ledger

from finance_copilot import changes
from finance_copilot.changes import permissions

AGENT = "mcp:Claude Code"


@pytest.fixture
def conn(tmp_path, monkeypatch):
    from finance_copilot.config import settings

    path = str(tmp_path / "finance.db")
    monkeypatch.setattr(settings, "db_path", path)
    conn = payee_ledger(path, extra=(
        ("v1", "SHOP ONE", "SHOP ONE"), ("w1", "OTHER", "SHOP TWO"), ("n1", None, "CARD SHOP")))
    yield conn
    conn.close()


def made(conn, name, data):
    return changes.apply_now(conn, name, data)[0]


def ask(conn, name, data, **who):
    return changes.propose_or_apply(conn, name, data, **{"actor": AGENT, **who}).status


def allow(conn, name, data, **who):
    first = changes.propose_or_apply(conn, name, data, **{"actor": AGENT, **who})
    assert first.status == "waiting"
    offered = changes.get_change(conn, first.change_id)["always_covers"]
    assert offered
    changes.decide(conn, first.change_id, True, remember="always")
    return offered


def put(category, *ids):
    return {"transaction_ids": list(ids), "values": {"category": category}}


def test_one_payee_any_value_and_no_other_payee(conn):
    made(conn, "rename_payee", {"transaction_id": "t1", "name": "Shop"})
    assert allow(conn, "set_category", put("Shopping", "t1")) == "Shop"
    assert ask(conn, "set_category", put("Travel", "v1")) == "applied"
    assert ask(conn, "set_category", put("Travel", "t3")) == "waiting"
    assert ask(conn, "set_category", put("Housing", "t1", "t3")) == "waiting"
    [permission] = permissions.listed(conn)
    assert (permission["covers"], permission["summary"]) == ("Shop", "Categorise transactions")


def test_each_payee_has_a_permission_of_its_own(conn):
    allow(conn, "add_note", {"transaction_id": "t1", "note": "a"})
    allow(conn, "add_note", {"transaction_id": "t3", "note": "a"})
    first, second = permissions.listed(conn)
    permissions.revoke(conn, first["id"])
    assert ask(conn, "add_note", {"transaction_id": "t1", "note": "b"}) == "waiting"
    assert ask(conn, "add_note", {"transaction_id": "t3", "note": "b"}) == "applied"


def test_names_that_change_hands_do_not_move_it(conn):
    made(conn, "rename_payee", {"transaction_id": "t1", "name": "Uber"})
    allow(conn, "set_category", put("Travel", "t1"))
    # Another payee takes the name, and the first one another.
    made(conn, "rename_payee", {"transaction_id": "t1", "name": "Cabs"})
    made(conn, "rename_payee", {"transaction_id": "t3", "name": "Uber"})
    made(conn, "rename_transaction", {"transaction_id": "w1", "name": "Uber"})
    for other in ("t3", "w1"):
        assert ask(conn, "set_category", put("Travel", other)) == "waiting"
    assert ask(conn, "set_category", put("Shopping", "v1")) == "applied"
    assert [p["covers"] for p in permissions.listed(conn)] == ["Cabs"]


def test_a_payee_the_parser_files_elsewhere_later_asks_again(conn):
    allow(conn, "add_note", {"transaction_id": "t1", "note": "a"})
    conn.execute("UPDATE transactions SET counterparty_key = 'DINNER' WHERE counterparty_key = 'SHOP ONE'")
    conn.commit()
    for tid in ("t1", "t3"):
        assert ask(conn, "add_note", {"transaction_id": tid, "note": "b"}) == "waiting"
    assert [p["covers"] for p in permissions.listed(conn)] == ["a payee that is no longer here"]


def test_a_payment_with_no_payee_to_know_it_by_asks_every_time(conn):
    change = changes.propose(conn, "add_note", {"transaction_id": "n1", "note": "x"}, actor=AGENT)[1]
    detail = changes.get_change(conn, change)
    assert detail["can_always"] is False and detail["always_covers"] is None


def test_a_group_and_the_payee_in_it(conn):
    goa, delhi = (made(conn, "create_group", {"name": n}).group_id for n in ("Goa", "Delhi"))
    made(conn, "rename_payee", {"transaction_id": "t1", "name": "Shop"})
    assert allow(conn, "add_to_group", {"group_id": goa, "transaction_id": "t1"}) == "Shop in the group Goa"
    assert ask(conn, "add_to_group", {"group_id": goa, "transaction_id": "v1"}) == "applied"
    assert ask(conn, "add_to_group", {"group_id": goa, "transaction_id": "t3"}) == "waiting"
    assert ask(conn, "add_to_group", {"group_id": delhi, "transaction_id": "w1"}) == "waiting"
    assert allow(conn, "update_group", {"group_id": goa, "note": "beach"}) == "the group Goa"
    assert ask(conn, "update_group", {"group_id": goa, "name": "Goa 2"}) == "applied"
    assert ask(conn, "update_group", {"group_id": delhi, "name": "Goa"}) == "waiting"


def test_a_person_and_whoever_they_match(conn):
    ravi, meena = (made(conn, "add_person", {"name": n}).person_id for n in ("Ravi", "Meena"))
    assert allow(conn, "update_person", {"person_id": ravi, "relationship": "friend"}) == "Ravi"
    assert ask(conn, "update_person", {"person_id": ravi, "name": "Ravi K"}) == "applied"
    assert ask(conn, "update_person", {"person_id": meena, "name": "Ravi"}) == "waiting"


def test_a_rule_cannot_be_turned_to_another_payee(conn):
    rule = made(conn, "create_rule", {"pattern": "shop one", "category": "Shopping"}).rule_id
    assert allow(conn, "update_rule", {"rule_id": rule, "category": "Travel"}) == "the rule for shop one"
    assert ask(conn, "update_rule", {"rule_id": rule, "category": "Housing"}) == "applied"
    assert ask(conn, "update_rule", {"rule_id": rule, "pattern": "shop two"}) == "waiting"


@pytest.mark.parametrize("name, data", [
    ("create_rule", {"pattern": "shop one", "category": "Shopping"}),
    ("create_group", {"name": "Goa"}), ("add_person", {"name": "Asha"}), ("create_category", {"name": "Pets"}),
])
def test_making_something_new_asks_every_time(conn, name, data):
    change = changes.propose(conn, name, data, actor=AGENT)[1]
    assert changes.get_change(conn, change)["can_always"] is False


def test_deleting_something_asks_every_time(conn):
    group = made(conn, "create_group", {"name": "Goa"}).group_id
    change = changes.propose(conn, "delete_group", {"group_id": group}, actor=AGENT)[1]
    assert changes.get_change(conn, change)["can_always"] is False


def test_one_given_to_ask_ai_before_has_the_same_scope(conn):
    chat = {"actor": "chat", "conversation_id": "c1"}
    first = changes.propose_or_apply(conn, "add_note", {"transaction_id": "t1", "note": "a"}, **chat)
    allowed_before(conn, first.change_id, "c1")
    changes.decide(conn, first.change_id, True)
    assert ask(conn, "add_note", {"transaction_id": "v1", "note": "b"}, **chat) == "applied"
    assert ask(conn, "add_note", {"transaction_id": "t3", "note": "b"}, **chat) == "waiting"
    assert ask(conn, "add_note", {"transaction_id": "v1", "note": "c"}, actor="chat", conversation_id="c2") == "waiting"


def test_two_rules_with_the_same_last_digits_are_told_apart(conn):
    conn.execute("UPDATE transactions SET raw_description = 'PAY 500123451234' WHERE id = 't1'")
    conn.commit()
    rule = made(conn, "create_rule", {"pattern": "500123451234", "category": "Shopping"}).rule_id
    assert allow(conn, "update_rule", {"rule_id": rule, "category": "Travel"}) == "the rule for 500123451234"
