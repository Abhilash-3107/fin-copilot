"""Null is not given, empty is cleared: an assistant that fills the arguments it does not
mean with null must not wipe what the person typed."""
from __future__ import annotations

import pytest
from agent_helpers import approve, ask, open_ledger, rows
from assistant_helpers import quiet_models, seeded_ledger
from test_agent_writes import ARGUMENTS, payment

from finance_copilot import changes
from finance_copilot.actions import ActionError, actions, agent
from finance_copilot.actions.registry import schema_of
from finance_copilot.assistant.conduct import CONDUCT

WRITES = sorted(a.name for a in actions() if a.effect == "write")
NEW_VALUE = {"add_note": "note", "rename_payee": "name", "rename_transaction": "name", "set_tags": "tags"}


@pytest.fixture
def conn(monkeypatch):
    quiet_models(monkeypatch)
    monkeypatch.setenv("FC_TODAY", "2026-12-20")
    seeded_ledger()
    found = open_ledger()
    yield found
    found.close()


def made(conn, name, data):
    answer = ask(conn, name, data)
    approve(conn, answer)
    return answer


def read(found, arguments):
    """What `_arguments` makes of them, or why not."""
    try:
        data = agent._arguments(found, arguments)
    except ActionError as error:
        return error.code, error.message
    return data.model_dump(), sorted(data.model_fields_set)


def _required_value(part):
    if "enum" in part:
        return part["enum"][0]
    return {"string": "x", "number": 1, "integer": 1, "array": ["x"], "boolean": True}[part.get("type", "string")]


@pytest.mark.parametrize("name", WRITES)
def test_null_is_the_same_as_left_out(name):
    found = next(a for a in actions() if a.name == name)
    schema = schema_of(found.agent_input_model)
    needed = {n: _required_value(schema["properties"][n]) for n in schema.get("required", [])}
    optional = [n for n in schema["properties"] if n not in needed]
    assert read(found, {**needed, **dict.fromkeys(optional)}) == read(found, needed)
    for one in optional:
        assert read(found, {**needed, one: None}) == read(found, needed), one
    # And a null for a required one is as if it were missing.
    for one in needed:
        assert read(found, {**needed, one: None}) == read(found, {k: v for k, v in needed.items() if k != one}), one


@pytest.mark.parametrize("name,field", sorted(NEW_VALUE.items()))
def test_the_new_value_is_needed(conn, name, field):
    found = next(a for a in actions() if a.name == name)
    schema = schema_of(found.agent_input_model)
    assert field in schema["required"]
    assert "anyOf" not in schema["properties"][field]
    arguments = {k: v for k, v in ARGUMENTS[name](conn).items() if k != field}
    empty = "an empty list" if field == "tags" else "empty text"
    for sent in (arguments, {**arguments, field: None}):
        with pytest.raises(ActionError) as refused:
            ask(conn, name, sent)
        assert refused.value.message == f"{field} is needed. Send {empty} to clear {'them' if field == 'tags' else 'it'}."


EDITS = [n for n in WRITES if n.startswith("update_") or n == "set_model"]


@pytest.mark.parametrize("name", EDITS)
def test_an_edit_that_changes_nothing_is_refused(name):
    found = next(a for a in actions() if a.name == name)
    schema = schema_of(found.agent_input_model)
    needed = {n: _required_value(schema["properties"][n]) for n in schema.get("required", [])}
    with pytest.raises(ActionError) as refused:
        agent._arguments(found, {**needed, **{n: None for n in schema["properties"] if n not in needed}})
    assert refused.value.message.startswith("Nothing to change")


# --- empty clears, and is stored as the app stores it -----------------------------------


def _fact(conn, answer, word):
    detail = changes.get_change(conn, answer["change_id"])
    [fact] = [f for row in detail["rows"] for f in row["facts"] if f["fact"] == word]
    return fact


def _cleared(conn, name, arguments, word, query, *params, stored=None):
    answer = ask(conn, name, arguments)
    assert answer["status"] == "waiting", answer
    assert _fact(conn, answer, word)["after"] is None
    approve(conn, answer)
    assert rows(conn, query, *params) == [stored]


@pytest.mark.parametrize("empty", ["", "  "])
def test_a_note_a_name_and_an_account_name(conn, empty):
    tid = payment(conn)
    note = "SELECT user_note FROM transactions WHERE id = ?"
    made(conn, "add_note", {"transaction_id": tid, "note": "mine"})
    _cleared(conn, "add_note", {"transaction_id": tid, "note": empty}, "Note", note, tid)
    named = "SELECT display_name FROM transactions WHERE id = ?"
    made(conn, "rename_transaction", {"transaction_id": tid, "name": "Mine"})
    _cleared(conn, "rename_transaction", {"transaction_id": tid, "name": empty}, "Name", named, tid)
    account = rows(conn, "SELECT id FROM accounts")[0]
    made(conn, "rename_account", {"account_id": account, "name": "Salary"})
    _cleared(conn, "rename_account", {"account_id": account, "name": empty}, "Name",
             "SELECT name FROM accounts WHERE id = ?", account)


def test_a_payee_name(conn):
    tid = payment(conn)
    made(conn, "rename_payee", {"transaction_id": tid, "name": "The baker"})
    made(conn, "rename_payee", {"transaction_id": tid, "name": ""})
    assert rows(conn, "SELECT COUNT(*) FROM payee_names") == [0]


def _labelled(conn):
    """A transaction with a category and a subcategory, a merchant and a tag."""
    tid = rows(conn, "SELECT transaction_id FROM annotations WHERE subcategory IS NOT NULL")[0]
    category, under = conn.execute(
        "SELECT category, subcategory FROM annotations WHERE transaction_id = ?", (tid,)).fetchone()
    made(conn, "set_category", {
        "transaction_ids": [tid], "category": category, "subcategory": under, "merchant": "Shop", "tags": ["a"]})
    return tid, category, under


COLUMN = "SELECT {} FROM annotations WHERE transaction_id = ?"


def test_tags_merchant_and_subcategory(conn):
    tid, category, under = _labelled(conn)
    keep = {"transaction_ids": [tid], "category": category}
    _cleared(conn, "set_tags", {"transaction_id": tid, "tags": []}, "Tags", COLUMN.format("tags"), tid, stored="[]")
    made(conn, "set_tags", {"transaction_id": tid, "tags": ["a"]})
    _cleared(conn, "set_category", {**keep, "merchant": ""}, "Merchant", COLUMN.format("merchant"), tid)
    _cleared(conn, "set_category", {**keep, "tags": []}, "Tags", COLUMN.format("tags"), tid, stored="[]")
    _cleared(conn, "set_category", {**keep, "subcategory": ""}, "Subcategory", COLUMN.format("subcategory"), tid)


def test_a_label_said_again_keeps_what_was_not_sent(conn):
    tid, category, under = _labelled(conn)
    keep = {"transaction_ids": [tid], "category": category}
    for more in ({}, {"subcategory": None, "merchant": None, "tags": None}):
        answer = ask(conn, "set_category", {**keep, **more})
        assert answer["status"] == "unchanged", answer
    made(conn, "set_category", {**keep, "merchant": "Another"})
    assert conn.execute(COLUMN.format("subcategory || '|' || merchant || '|' || tags"), (tid,)).fetchone()[0] \
        == f'{under}|Another|["a"]'
    # Another category has subcategories of its own.
    made(conn, "set_category", {"transaction_ids": [tid], "category": "Shopping"})
    assert rows(conn, COLUMN.format("subcategory"), tid) == [None]


def test_the_app_still_clears_a_subcategory_it_leaves_out(conn):
    tid, category, _ = _labelled(conn)
    changes.apply_now(conn, "set_category", {"transaction_ids": [tid], "values": {"category": category}})
    assert rows(conn, COLUMN.format("subcategory"), tid) == [None]


@pytest.mark.parametrize("name,table,first,same", [
    ("update_rule", "user_rules", ("create_rule", {"pattern": "corner"}), {"merchant": "Shop"}),
    ("update_policy", "review_policies", ("create_policy", {"max_amount": 100}), {"max_amount": 200}),
])
def test_a_rule_keeps_its_subcategory_when_its_category_is_said_again(conn, name, table, first, same):
    category, under = conn.execute(
        "SELECT p.name, c.name FROM categories c JOIN categories p ON p.id = c.parent_id LIMIT 1").fetchone()
    for found in rows(conn, "SELECT id FROM review_policies"):
        changes.apply_now(conn, "delete_policy", {"policy_id": found})
    out = changes.apply_now(conn, first[0], {**first[1], "category": category, "subcategory": under})[0]
    ids = {"rule_id": out.rule_id} if name == "update_rule" else {"policy_id": out.policy_id}
    made(conn, name, {**ids, "category": category, "subcategory": None, **same})
    query = f"SELECT subcategory_id IS NOT NULL FROM {table} WHERE id = ?"
    [made_id] = ids.values()
    assert rows(conn, query, made_id) == [1]
    if name == "update_rule":
        made(conn, name, {**ids, "category": category, "subcategory": ""})
        assert rows(conn, query, made_id) == [0]


def test_a_group_and_its_members(conn):
    group = changes.apply_now(conn, "create_group", {"name": "Trip", "note": "n", "labels": ["a"]})[0].group_id
    tid = payment(conn)
    made(conn, "add_to_group", {"group_id": group, "transaction_id": tid, "people": ["Asha"], "role": "paid"})
    mine = "SELECT {} FROM transaction_groups WHERE id = ?"
    _cleared(conn, "update_group", {"group_id": group, "note": ""}, "Note", mine.format("note"), group)
    _cleared(conn, "update_group", {"group_id": group, "labels": []}, "Labels", mine.format("labels"), group)
    member = {"group_id": group, "transaction_id": tid}
    query = "SELECT people FROM transaction_group_members WHERE transaction_id = ?"
    _cleared(conn, "update_group_member", {**member, "people": []}, "People", query, tid)
    for field in ("role", "txn_type"):
        with pytest.raises(ActionError) as refused:
            ask(conn, "update_group_member", {**member, field: ""})
        assert "cannot be cleared" in refused.value.message


def test_a_person(conn):
    person = changes.apply_now(
        conn, "add_person", {"name": "Zed", "upi": "zed@ybl", "relationship": "friend"})[0].person_id
    mine = "SELECT {} FROM people WHERE id = ?"
    _cleared(conn, "update_person", {"person_id": person, "upi": ""}, "Match", mine.format("upi"), person)
    _cleared(conn, "update_person", {"person_id": person, "relationship": ""}, "Relationship",
             mine.format("relationship"), person)


def test_a_rule(conn):
    rule = changes.apply_now(conn, "create_rule", {
        "pattern": "corner", "category": "Food & Dining", "merchant": "Shop", "subcategory": None})[0].rule_id
    _cleared(conn, "update_rule", {"rule_id": rule, "merchant": ""}, "Merchant",
             "SELECT merchant FROM user_rules WHERE id = ?", rule)
    answer = ask(conn, "create_rule", {"pattern": "grocer", "category": "Shopping", "subcategory": "", "merchant": ""})
    approve(conn, answer)
    assert rows(conn, "SELECT COUNT(*) FROM user_rules WHERE pattern = 'grocer' AND merchant IS NULL "
                "AND subcategory_id IS NULL") == [1]


@pytest.mark.parametrize("name,field", [
    ("update_person", "name"), ("update_group", "name"), ("update_rule", "pattern"), ("update_rule", "category"),
    ("update_policy", "category"), ("set_model", "llm_model"), ("set_model", "ollama_url"),
    ("set_model", "llm_base_url"), ("set_model", "llm_provider"),
])
def test_what_cannot_be_emptied_is_refused_in_a_sentence(name, field):
    found = next(a for a in actions() if a.name == name)
    schema = schema_of(found.agent_input_model)
    needed = {n: _required_value(schema["properties"][n]) for n in schema.get("required", [])}
    with pytest.raises(ActionError) as refused:
        agent._arguments(found, {**needed, field: ""})
    assert refused.value.code == "invalid_input"
    assert refused.value.message.endswith(".") and ":" not in refused.value.message


def test_a_clearable_field_says_how():
    for name, field in [
        ("add_note", "note"), ("rename_payee", "name"), ("rename_transaction", "name"), ("set_tags", "tags"),
        ("set_category", "merchant"), ("set_category", "subcategory"), ("set_category", "tags"),
        ("update_group", "note"), ("update_group", "labels"), ("update_group_member", "people"),
        ("update_group_member", "labels"), ("update_person", "upi"), ("update_person", "relationship"),
        ("update_rule", "merchant"), ("update_rule", "subcategory"), ("rename_account", "name"),
    ]:
        found = next(a for a in actions() if a.name == name)
        said = schema_of(found.agent_input_model)["properties"][field]["description"]
        assert "mpty" in said or "Blank" in said, (name, field, said)
        assert "null" not in said.lower(), (name, field, said)


# --- what the assistant is told ----------------------------------------------------------


def test_the_chat_is_not_told_of_a_tool_it_does_not_have(conn):
    arguments = {"transaction_id": payment(conn), "note": "hi"}
    said = ask(conn, "add_note", arguments, actor="chat")["message"]
    assert "Waiting for approval" in said and "get_change" not in said and "Do not ask again" in said
    assert "get_change" in ask(conn, "add_note", {**arguments, "note": "ho"})["message"]
    assert "until a result says it was applied" in CONDUCT and "get_change" not in CONDUCT


# --- a blank that means nothing is refused, never read as something ----------------------


@pytest.mark.parametrize("name,field", [
    ("update_rule", "enabled"), ("update_policy", "enabled"), ("update_policy", "max_amount"),
    ("update_settings", "developer_mode"), ("update_settings", "confidence_percent"),
])
@pytest.mark.parametrize("blank", ["", "  "])
def test_a_blank_switch_or_number_is_refused(name, field, blank):
    found = next(a for a in actions() if a.name == name)
    schema = schema_of(found.agent_input_model)
    needed = {n: _required_value(schema["properties"][n]) for n in schema.get("required", [])}
    with pytest.raises(ActionError) as refused:
        agent._arguments(found, {**needed, field: blank})
    assert refused.value.code == "invalid_input" and field in refused.value.message


def test_a_blank_does_not_switch_a_rule_off(conn):
    rule = changes.apply_now(conn, "create_rule", {"pattern": "corner", "category": "Shopping"})[0].rule_id
    with pytest.raises(ActionError):
        ask(conn, "update_rule", {"rule_id": rule, "enabled": ""})
    assert changes.waiting(conn) == []


LISTS = [
    (a.name, field) for a in actions() if a.effect == "write"
    for field, part in schema_of(a.agent_input_model).get("properties", {}).items()
    if "array" in {k.get("type") for k in part.get("anyOf", [part])}
]


@pytest.mark.parametrize("name,field", LISTS)
def test_a_blank_list_is_refused_with_what_to_send(name, field):
    found = next(a for a in actions() if a.name == name)
    schema = schema_of(found.agent_input_model)
    needed = {n: _required_value(schema["properties"][n]) for n in schema.get("required", [])}
    for blank in ("", " "):
        with pytest.raises(ActionError) as refused:
            agent._arguments(found, {**needed, field: blank})
        assert "empty list" in refused.value.message and field in refused.value.message


# --- the keys of an answer -----------------------------------------------------------------


def test_names_used_as_keys_are_cleaned_and_none_is_lost():
    said = agent._for_reading({"Caf\u00e9\u200b": 1, "a": 2, "a\u200b": 3, "b\u200b": 4, "b\u200c": 5})
    assert said["Caf\u00e9"] == 1 and said["a"] == 2 and sorted(said.values()) == [1, 2, 3, 4, 5]
