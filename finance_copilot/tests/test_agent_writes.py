"""Every change to the ledger by its agent form: asked for, nothing changed, approved,
applied as shown, and undone."""
from __future__ import annotations

import pytest
from agent_helpers import approve, ask, open_ledger, rows
from assistant_helpers import quiet_models, seeded_ledger
from changes_helpers import dump

from finance_copilot import changes
from finance_copilot.actions import ActionError, actions, get_action
from finance_copilot.changes.engine import apply_now


@pytest.fixture
def conn(monkeypatch):
    quiet_models(monkeypatch)
    monkeypatch.setenv("FC_TODAY", "2026-12-20")
    seeded_ledger()
    found = open_ledger()
    yield found
    found.close()


def payment(conn, where="t.debit_credit = 'debit'", nth=0):
    """A transaction of an open month with a payee and no pair or group."""
    return rows(conn, f"""
        SELECT t.id FROM transactions t WHERE {where} AND t.counterparty_key IS NOT NULL
        AND substr(t.txn_date, 1, 7) NOT IN (SELECT month FROM month_closes)
        AND t.id NOT IN (SELECT transaction_id FROM transaction_group_members)
        AND t.id NOT IN (SELECT txn_a FROM transaction_links UNION SELECT txn_b FROM transaction_links)
        ORDER BY t.txn_date DESC, t.id""")[nth]


def category(conn, name="Shopping"):
    return rows(conn, "SELECT id FROM categories WHERE name = ? AND parent_id IS NULL", name)[0]


def sub(conn, name, parent="Shopping"):
    return apply_now(conn, "create_subcategory", {"parent_id": category(conn, parent), "name": name})[0].id


def made(conn, name, data):
    return apply_now(conn, name, data)[0]


def guess(conn, nth=0):
    """A transaction carrying a machine guess below the review bar."""
    tid = payment(conn, nth=nth)
    conn.execute("DELETE FROM annotations WHERE transaction_id = ?", (tid,))
    conn.execute(
        "INSERT INTO annotations (id, transaction_id, category, source, confidence, tags) "
        "VALUES (?, ?, 'Shopping', 'llm', 0.4, '[]')", (f"g-{tid}", tid))
    conn.commit()
    return tid


def group_with(conn):
    group = made(conn, "create_group", {"name": "Trip"}).group_id
    tid = payment(conn)
    made(conn, "add_to_group", {"group_id": group, "transaction_id": tid})
    return group, tid


def person(conn):
    return made(conn, "add_person", {"name": "Zed Zebra", "upi": "zedzebra@upi"}).person_id


def rule(conn):
    key = rows(conn, "SELECT raw_description FROM transactions WHERE id = ?", guess(conn))[0]
    return made(conn, "create_rule", {"pattern": key.split("/")[1], "category": "Travel"}).rule_id


def policy(conn):
    return made(conn, "create_policy", {"max_amount": 100, "category": "Shopping"}).policy_id


def pairable(conn):
    """A debit in one account and a credit of the same amount and day in another."""
    conn.execute("INSERT INTO accounts (id, bank_name, account_ref) VALUES ('other', 'hdfc', '123456780000')")
    conn.execute(
        "INSERT INTO statements (id, bank_name, parser_version, statement_month, account_id) "
        "VALUES ('other_s', 'hdfc', '1', '2026-12', 'other')")
    for tid, sid, direction in (
        ("pair_out", rows(conn, "SELECT id FROM statements WHERE id != 'other_s' ORDER BY period_end DESC")[0], "debit"),
        ("pair_in", "other_s", "credit"),
    ):
        conn.execute(
            "INSERT INTO transactions (id, statement_id, txn_date, amount, debit_credit, raw_description) "
            "VALUES (?, ?, '2026-12-03', 4321.0, ?, 'OWN ACCOUNT MOVE')", (tid, sid, direction))
    conn.commit()


def statement(conn):
    return rows(conn, "SELECT id FROM statements ORDER BY period_start DESC")[0]


def _rename_transaction(conn):
    return {"transaction_id": payment(conn), "name": "The corner shop"}


def _apply_to_similar(conn):
    donor = rows(conn, "SELECT transaction_id FROM annotations WHERE source = 'manual'")[0]
    other = guess(conn, nth=1)
    return {"from_transaction_id": donor, "transaction_ids": [other]}


def _confirm_guess(conn):
    return {"transaction_ids": [guess(conn), guess(conn, nth=1)]}


def _forget_payee(conn):
    found = ask(conn, "list_rules")
    row = next(r for r in found["rows"] if r["kind"] == "remembered_payee")
    return {"payee_key": row["payee_key"], "direction": row["direction"]}


def _pair(conn):
    pairable(conn)
    return {"transaction_id": "pair_out", "with_transaction_id": "pair_in"}


def _unpair(conn):
    pairable(conn)
    made(conn, "pair_movements", {"transaction_id": "pair_out", "with_transaction_id": "pair_in"})
    return {"transaction_id": "pair_out"}


def _unsnooze(conn):
    made(conn, "skip_item", {"transaction_id": guess(conn)})
    return {}


def _reopen(conn):
    month = rows(conn, "SELECT month FROM month_closes")
    if not month:
        made(conn, "close_month", {"month": "2026-10"})
        return {"month": "2026-10"}
    return {"month": month[-1]}


def _close(conn):
    month = _reopen(conn)["month"]
    made(conn, "reopen_month", {"month": month})
    return {"month": month}


def _map_orphan(conn):
    tid = payment(conn)
    conn.execute("DELETE FROM annotations WHERE transaction_id = ?", (tid,))
    conn.execute(
        "INSERT INTO annotations (id, transaction_id, category, category_id, subcategory, source, confidence, tags) "
        "VALUES ('orph', ?, 'Shopping', ?, 'Lost one', 'manual', 1.0, '[]')", (tid, category(conn)))
    conn.commit()
    return {"category_id": category(conn), "name": "Lost one", "target_id": sub(conn, "Found one")}


def _merge(conn):
    return {"source_id": sub(conn, "Old bits"), "target_id": sub(conn, "New bits")}


def _dismiss(conn):
    return {"keep_id": sub(conn, "Trinket"), "merge_id": sub(conn, "Trinkets")}


def _member(conn):
    group, tid = group_with(conn)
    return {"group_id": group, "transaction_id": tid}


ARGUMENTS = {
    "add_note": lambda c: {"transaction_id": payment(c), "note": "for the flat"},
    "add_person": lambda c: {"name": "Zed Zebra"},
    "add_to_group": lambda c: {
        "group_id": made(c, "create_group", {"name": "Trip"}).group_id, "transaction_id": payment(c)},
    "apply_rule": lambda c: {"rule_id": rule(c)},
    "apply_to_similar": _apply_to_similar,
    "clear_statement_labels": lambda c: {"statement_id": statement(c)},
    "close_month": _close,
    "confirm_guess": _confirm_guess,
    "create_category": lambda c: {"name": "Hobbies"},
    "create_group": lambda c: {"name": "Goa"},
    "create_policy": lambda c: {"max_amount": 100, "category": "Shopping"},
    "create_rule": lambda c: {"pattern": "corner grocer", "category": "Shopping"},
    "create_subcategory": lambda c: {"parent_id": category(c), "name": "Trinkets"},
    "delete_group": lambda c: {"group_id": group_with(c)[0]},
    "delete_person": lambda c: {"person_id": person(c)},
    "delete_policy": lambda c: {"policy_id": policy(c)},
    "delete_rule": lambda c: {"rule_id": rule(c)},
    "delete_statement": lambda c: {"statement_id": statement(c)},
    "dismiss_lookalike": _dismiss,
    "forget_payee": _forget_payee,
    "map_orphan": _map_orphan,
    "merge_subcategories": _merge,
    "move_statement": lambda c: {"statement_id": statement(c), "new_account": True, "name": "Second"},
    "pair_movements": _pair,
    "remove_from_group": _member,
    "rename_account": lambda c: {"account_id": rows(c, "SELECT id FROM accounts")[0], "name": "Daily"},
    "rename_payee": lambda c: {"transaction_id": payment(c), "name": "The baker"},
    "rename_subcategory": lambda c: {"category_id": sub(c, "Trinkets"), "name": "Baubles"},
    "rename_transaction": _rename_transaction,
    "reopen_month": _reopen,
    "set_category": lambda c: {"transaction_ids": [payment(c)], "category": "Shopping"},
    "set_tags": lambda c: {"transaction_id": rows(c, "SELECT transaction_id FROM annotations")[0], "tags": ["a"]},
    "skip_item": lambda c: {"transaction_id": guess(c)},
    "unpair_movements": _unpair,
    "unsnooze": _unsnooze,
    "update_group": lambda c: {"group_id": group_with(c)[0], "note": "shared"},
    "update_group_member": lambda c: {**_member(c), "role": "paid"},
    "update_person": lambda c: {"person_id": person(c), "relationship": "friend"},
    "update_policy": lambda c: {"policy_id": policy(c), "enabled": False},
    "update_rule": lambda c: {"rule_id": rule(c), "enabled": False},
}
# Where an undo is refused by design or cannot give back the exact rows.
NO_UNDO = {"close_month", "delete_statement"}


def test_every_ledger_write_has_a_case():
    assert sorted(ARGUMENTS) == sorted(a.name for a in actions() if a.effect == "write" and not a.outside)


@pytest.mark.parametrize("name", sorted(ARGUMENTS))
def test_asked_approved_and_undone(conn, name):
    arguments = ARGUMENTS[name](conn)
    before = dump(conn)
    answer = ask(conn, name, arguments)
    assert answer["status"] == "waiting" and answer["change_id"] and answer["summary"]
    assert answer["change_id"] in answer["message"] and "get_change" in answer["message"]
    assert "do not ask again" in answer["message"].lower()
    assert dump(conn) == before, "asking changed the ledger"
    assert approve(conn, answer).status == "applied"
    assert ask(conn, "get_change", {"id": answer["change_id"]})["facts"]["status"] == "applied"
    if name not in NO_UNDO:
        changes.undo(conn, answer["change_id"])
        assert dump(conn) == before


def test_a_filter_is_fixed_to_ids_when_asked(conn):
    tid = payment(conn)
    key = rows(conn, "SELECT raw_description FROM transactions WHERE id = ?", tid)[0]
    answer = ask(conn, "set_category", {"filter": {"text": key}, "category": "Shopping"})
    stored = rows(conn, "SELECT input_json FROM change_sets WHERE id = ?", answer["change_id"])[0]
    assert tid in stored and "filter" not in stored


def _named_again(conn, **more):
    """A payment the person has labelled, then named with the same category by an assistant.
    What it says it would do."""
    tid = payment(conn)
    made(conn, "set_category", {"transaction_ids": [tid], "how": "answer", "values": {"category": "Shopping"}})
    conn.execute("UPDATE annotations SET merchant = NULL WHERE transaction_id = ?", (tid,))
    conn.commit()
    return tid, lambda: ask(conn, "set_category", {"transaction_ids": [tid], "category": "Shopping", **more})


def test_a_payment_set_aside_is_a_change_though_its_label_is_the_same(conn):
    tid, again = _named_again(conn)
    conn.execute("UPDATE transactions SET review_snoozed_at = '2026-12-01 00:00:00' WHERE id = ?", (tid,))
    conn.commit()
    answer = again()
    assert answer["status"] == "waiting", answer
    assert tid in approve(conn, answer).output.updated


def test_no_merchant_and_an_empty_one_are_the_same(conn):
    """So a confident machine label, named again, is not taken over as the person's."""
    tid = payment(conn)
    conn.execute("DELETE FROM annotations WHERE transaction_id = ?", (tid,))
    conn.execute(
        "INSERT INTO annotations (id, transaction_id, merchant, category, category_id, source, confidence, tags) "
        "VALUES (?, ?, '', 'Shopping', ?, 'rule', 1.0, '[]')", (f"r-{tid}", tid, category(conn)))
    conn.commit()
    answer = ask(conn, "set_category", {"transaction_ids": [tid], "category": "Shopping", "merchant": ""})
    assert answer["status"] == "unchanged", answer


@pytest.mark.parametrize("given", [
    {}, {"filter": {}}, {"filter": {"tags": []}}, {"filter": {"amount": {}}}, {"transaction_ids": []},
    {"filter": {"direction": "out"}, "transaction_ids": ["x"]},
])
def test_set_category_needs_to_be_told_which(conn, given):
    with pytest.raises(ActionError) as refused:
        ask(conn, "set_category", {**given, "category": "Shopping"})
    assert refused.value.code == "invalid_input"


@pytest.mark.parametrize("name, field", [
    ("set_category", "how"), ("set_category", "source"), ("set_category", "confidence"),
    ("set_category", "values"), ("apply_rule", "skip_transaction_ids"), ("confirm_guess", "guesses_only"),
])
def test_what_only_the_app_may_say_is_refused(conn, name, field):
    with pytest.raises(ActionError, match=field):
        ask(conn, name, {field: "x"})


def test_confirm_refuses_what_is_not_a_guess(conn):
    sorted_already = rows(conn, "SELECT transaction_id FROM annotations WHERE source = 'manual'")[0]
    with pytest.raises(ActionError, match="guess"):
        ask(conn, "confirm_guess", {"transaction_ids": [sorted_already]})


def test_an_agent_learns_the_new_id_from_get_change(conn):
    answer = ask(conn, "create_group", {"name": "Goa"})
    approve(conn, answer)
    facts = ask(conn, "get_change", {"id": answer["change_id"]})["facts"]
    assert facts["result"]["group_id"] == rows(conn, "SELECT id FROM transaction_groups WHERE name = 'Goa'")[0]


def test_nothing_to_change_is_unchanged(conn):
    tid = payment(conn)
    made(conn, "add_note", {"transaction_id": tid, "note": "hi"})
    answer = ask(conn, "add_note", {"transaction_id": tid, "note": "hi"})
    assert (answer["status"], answer["change_id"]) == ("unchanged", None)


@pytest.mark.parametrize("name", ["delete_statement", "clear_statement_labels"])
def test_the_demo_refuses_what_the_app_refuses(conn, monkeypatch, name):
    from finance_copilot.config import settings

    arguments = {"statement_id": statement(conn)}
    answer = ask(conn, name, arguments, actor="chat")
    monkeypatch.setattr(settings, "demo_mode", True)
    with pytest.raises(ActionError, match="demo"):
        ask(conn, name, arguments, actor="chat")
    with pytest.raises(ActionError, match="demo"):
        changes.decide(conn, answer["change_id"], True)



def test_an_unknown_id_is_not_quietly_left_out(conn):
    with pytest.raises(ActionError):
        ask(conn, "set_category", {"transaction_ids": [payment(conn), "nope"], "category": "Shopping"})


def test_forgetting_a_payee_takes_only_one_that_is_remembered(conn):
    with pytest.raises(ActionError) as told:
        ask(conn, "forget_payee", {"payee_key": "NOBODY", "direction": "out"})
    assert told.value.code == "not_found"


@pytest.mark.parametrize("direction, stored", [("out", "debit"), ("in", "credit")])
def test_forgetting_takes_the_direction_asked(conn, monkeypatch, direction, stored):
    from types import SimpleNamespace

    remembered = SimpleNamespace(counterparty_key="SHOP", direction=stored, payee="Shop")
    monkeypatch.setattr("finance_copilot.actions.write_labels.list_learned_rules", lambda c: [remembered])
    action = get_action("forget_payee")
    kept = action.handler.from_agent(conn, action.agent_input_model(payee_key="SHOP", direction=direction))
    assert kept.direction == stored
    with pytest.raises(ActionError):
        other = "in" if direction == "out" else "out"
        action.handler.from_agent(conn, action.agent_input_model(payee_key="SHOP", direction=other))


def test_the_same_policy_is_not_made_twice(conn):
    arguments = {"max_amount": 100, "category": "Shopping"}
    approve(conn, ask(conn, "create_policy", arguments))
    with pytest.raises(ActionError, match="already a rule for small payments"):
        ask(conn, "create_policy", arguments)
    assert rows(conn, "SELECT COUNT(*) FROM review_policies") == [1]


def test_nor_in_the_app(conn):
    from fastapi.testclient import TestClient

    from finance_copilot.main import app

    client = TestClient(app, base_url="http://127.0.0.1", headers={"Origin": "http://127.0.0.1"})
    body = {"kind": "small_personal_payment", "max_amount": 100, "category": "Shopping"}
    assert client.post("/api/policies", json=body).status_code == 201
    again = client.post("/api/policies", json=body)
    assert again.status_code == 409 and "already a rule for small payments" in again.json()["detail"]


def test_a_category_the_person_set_is_no_guess_to_confirm(conn):
    mine = rows(conn, "SELECT transaction_id FROM annotations WHERE source = 'manual'")[0]
    with pytest.raises(ActionError, match="guess"):
        ask(conn, "confirm_guess", {"transaction_ids": [mine]})
