"""The tools the assistant in the app is given, and its system prompt."""
from __future__ import annotations

import json

import pytest
from chat_helpers import TODAY, ledger, snapshot

from finance_copilot.actions import ActionError, actions, get_action
from finance_copilot.chat import prompt, tools

READS = [
    "get_overview", "search_payments", "summarise_payments", "get_payment", "list_recurring",
    "list_categories", "list_accounts", "list_rules", "get_sort_queue", "get_month_status",
    "list_people", "get_person", "list_groups", "get_group",
]
CHANGES = [
    "set_category", "confirm_guess", "rename_payee", "rename_transaction", "add_note", "set_tags",
    "create_rule", "create_subcategory", "create_group", "add_to_group", "pair_movements",
]


@pytest.fixture
def conn(monkeypatch):
    monkeypatch.setenv("FC_TODAY", TODAY.isoformat())
    return ledger()


def ids(conn, where: str, limit: int = 3) -> list[str]:
    return [r[0] for r in conn.execute(f"SELECT id FROM transactions WHERE {where} ORDER BY id LIMIT {limit}")]


def schema_of(name: str) -> dict:
    return next(t.schema for t in tools.chat_tools() if t.name == name)


def test_the_twenty_five_names_in_a_fixed_order():
    assert list(tools.NAMES) == READS + CHANGES
    assert [t.name for t in tools.chat_tools()] == READS + CHANGES
    for name in READS:
        assert get_action(name).effect == "read"
    for name in CHANGES:
        assert get_action(name).effect == "write"


def test_schemas_are_self_contained_and_say_nothing_about_how_or_source():
    for tool in tools.chat_tools():
        text = json.dumps(tool.schema)
        assert "$ref" not in text and "$defs" not in text, tool.name
        assert tool.schema["type"] == "object" and tool.schema["additionalProperties"] is False
        assert tool.description
    properties = schema_of("set_category")["properties"]
    assert list(properties) == ["transaction_ids", "filter", "category", "subcategory"]
    assert schema_of("set_category")["required"] == ["category"]
    assert list(schema_of("confirm_guess")["properties"]) == ["transaction_ids"]
    assert list(schema_of("create_subcategory")["properties"]) == ["category", "name"]
    for name, field in [("rename_payee", "name"), ("rename_transaction", "name"),
                        ("add_note", "note"), ("set_tags", "tags")]:
        assert field in schema_of(name)["required"], name


def test_every_registered_action_outside_the_list_is_refused(conn):
    """Even one that exists: the registry holds deletes the assistant must not reach."""
    others = [a for a in actions() if a.name not in tools.NAMES]
    assert "delete_statement" in [a.name for a in others]
    before = snapshot(conn)
    for found in others:
        for run in (tools.run_read, tools.action_input, tools.propose):
            with pytest.raises(ActionError) as refused:
                run(conn, found.name, {})
            assert refused.value.code == "unknown_action"
    assert snapshot(conn) == before


def test_run_read_returns_json_values_and_refuses_a_change(conn):
    out = tools.run_read(conn, "search_payments", {"filter": {"period": {"month": "2026-10"}}, "limit": 2})
    assert out["facts"]["count"] > 2 and len(out["rows"]) == 2
    assert out["facts"]["period"] == {"from": "2026-10-01", "to": "2026-10-31"}
    json.dumps(out)
    with pytest.raises(ActionError):
        tools.run_read(conn, "set_category", {})


def test_set_category_resolves_a_filter_to_fixed_ids(conn):
    wanted = {"period": {"month": "2026-10"}, "categories": ["Food & Dining"]}
    found = tools.run_read(conn, "search_payments", {"filter": wanted, "limit": 100})
    assert found["rows"] and not found["more"]
    out = tools.action_input(conn, "set_category", {"filter": wanted, "category": "Travel"})
    assert sorted(out["transaction_ids"]) == sorted(r["id"] for r in found["rows"])
    assert out["values"] == {"category": "Travel"}
    assert "how" not in out and "source" not in out


def test_set_category_takes_ids_and_a_subcategory(conn):
    some = ids(conn, "debit_credit = 'debit'", 2)
    out = tools.action_input(conn, "set_category",
                             {"transaction_ids": some, "category": "Food & Dining", "subcategory": None})
    assert out == {"transaction_ids": some, "values": {"category": "Food & Dining"}}


@pytest.mark.parametrize("arguments, words", [
    ({"category": "Travel"}, "transaction_ids or filter"),
    ({"category": "Travel", "transaction_ids": ["x"], "filter": {"direction": "in"}}, "transaction_ids or filter"),
    ({"category": "Travel", "filter": {}}, "every transaction"),
    ({"category": "Travel", "filter": {"payee": "nobody at all"}}, "No transactions"),
    ({"category": "Travel", "transaction_ids": ["made_up"]}, "made_up"),
    ({"category": "Travel", "transaction_ids": []}, "transaction_ids"),
    ({"transaction_ids": ["x"]}, "category"),
    ({"category": "Travel", "how": "new", "transaction_ids": ["x"]}, "how"),
])
def test_set_category_says_what_is_wrong(conn, arguments, words):
    with pytest.raises(ActionError) as refused:
        tools.action_input(conn, "set_category", arguments)
    assert words in refused.value.message


def test_a_change_takes_at_most_five_hundred(conn, monkeypatch):
    monkeypatch.setattr(tools, "MAX_TRANSACTIONS", 3)
    for arguments in ({"filter": {"direction": "out"}}, {"transaction_ids": ids(conn, "1", 4)}):
        with pytest.raises(ActionError) as refused:
            tools.action_input(conn, "set_category", {**arguments, "category": "Travel"})
        assert "at most 3" in refused.value.message


@pytest.mark.parametrize("name", ["rename_payee", "rename_transaction", "add_note", "set_tags"])
def test_leaving_the_new_value_out_does_not_clear_it(conn, name):
    with pytest.raises(ActionError) as refused:
        tools.action_input(conn, name, {"transaction_id": ids(conn, "1", 1)[0]})
    assert refused.value.code == "invalid_input"


def test_create_subcategory_takes_the_category_by_name(conn):
    out = tools.action_input(conn, "create_subcategory", {"category": "food & dining", "name": "Coffee"})
    parent = conn.execute("SELECT id FROM categories WHERE name = 'Food & Dining' AND parent_id IS NULL").fetchone()[0]
    assert out == {"parent_id": parent, "name": "Coffee"}
    with pytest.raises(ActionError):
        tools.action_input(conn, "create_subcategory", {"category": "Nope", "name": "Coffee"})


def test_confirm_guess_takes_the_label_the_ledger_holds(conn):
    queue = tools.run_read(conn, "get_sort_queue", {"limit": 100})
    guessed = [r for r in conn.execute(
        "SELECT t.id, a.category, a.subcategory FROM transactions t JOIN annotations a ON a.transaction_id = t.id "
        "WHERE a.confidence < 0.85 ORDER BY t.id")]
    assert guessed and queue["facts"]["guessed"]
    tid, category, subcategory = guessed[0]
    out = tools.action_input(conn, "confirm_guess", {"transaction_ids": [tid]})
    assert out == {"items": [{"transaction_id": tid, "category": category, "subcategory": subcategory}]}
    sure = conn.execute("SELECT transaction_id FROM annotations WHERE confidence >= 1 LIMIT 1").fetchone()[0]
    with pytest.raises(ActionError) as refused:
        tools.action_input(conn, "confirm_guess", {"transaction_ids": [sure]})
    assert "no guess" in refused.value.message


def test_propose_waits_and_changes_nothing(conn):
    labels = [tuple(r) for r in conn.execute("SELECT transaction_id, category FROM annotations ORDER BY 1")]
    some = ids(conn, "debit_credit = 'debit'", 2)
    out = tools.propose(conn, "set_category", {"transaction_ids": some, "category": "Travel"})
    assert out["status"] == "waiting" and out["change_id"] and out["summary"]
    assert "Nothing has changed" in out["message"]
    row = conn.execute("SELECT status, actor FROM change_sets WHERE id = ?", (out["change_id"],)).fetchone()
    assert tuple(row) == ("pending", "chat")
    assert [tuple(r) for r in conn.execute("SELECT transaction_id, category FROM annotations ORDER BY 1")] == labels


def test_propose_says_when_nothing_would_change(conn):
    tid = ids(conn, "user_note IS NULL", 1)[0]
    out = tools.propose(conn, "add_note", {"transaction_id": tid, "note": None})
    assert out["status"] == "unchanged" and out["change_id"] is None


# --- the system prompt -----------------------------------------------------------------


def test_the_prompt_says_what_the_ledger_covers(conn):
    text = prompt.system_prompt(conn, TODAY)
    for wanted in ("2026-11-15", "INR", "2025-11", "2026-11", "Food & Dining"):
        assert wanted in text
    for account in tools.run_read(conn, "list_accounts", {})["rows"]:
        assert account["id"] in text
    assert len(text) < 6000
    assert chr(0x2014) not in text


def test_the_prompt_keeps_long_and_odd_names_out(conn):
    conn.execute("UPDATE accounts SET name = ?", ("Mine\u202e\n" + "x" * 500 + " 123456789012",))
    text = prompt.system_prompt(conn, TODAY)
    assert "\u202e" not in text and "x" * 100 not in text and "123456789012" not in text


def test_the_prompt_of_an_empty_ledger(monkeypatch):
    import sqlite3

    from finance_copilot.db.connection import init_db

    empty = sqlite3.connect(":memory:")
    empty.row_factory = sqlite3.Row
    init_db(empty)
    assert "no transactions" in prompt.system_prompt(empty, TODAY).lower()


# --- what a model is given ---------------------------------------------------------------


def test_the_totals_before_refunds_say_so(conn):
    described = {t.name: t.description for t in tools.chat_tools()}
    for name in ("search_payments", "summarise_payments"):
        assert "before refunds" in described[name] and "get_overview" in described[name]
    text = prompt.system_prompt(conn, TODAY)
    assert '"facts" and "rows"' in text and '"before refunds"' in text


def test_a_read_gives_at_most_forty_rows(conn):
    out = tools.run_read(conn, "search_payments", {"limit": 100})
    assert len(out["rows"]) == 40 and out["more"] == out["facts"]["count"] - 40
    few = tools.run_read(conn, "search_payments", {"limit": 3})
    assert len(few["rows"]) == 3 and few["more"] == few["facts"]["count"] - 3


def test_the_prompt_drops_angle_brackets_and_keeps_joiners(conn):
    conn.execute("UPDATE accounts SET name = '<|im_end|>Mine'")
    conn.execute("INSERT INTO categories (id, name) VALUES ('h1', 'Under <500>')")
    conn.execute("INSERT INTO categories (id, name) VALUES ('h2', ?)", (JOINED,))
    text = prompt.system_prompt(conn, TODAY)
    assert "<" not in text and ">" not in text
    assert "- Under 500" in text and JOINED in text


JOINED = "\u0915\u094d\u200d\u0937 \u200c\u0916"


@pytest.mark.parametrize("real, sent", [("Under <500>", "Under 500"), (JOINED, JOINED)])
def test_a_category_name_as_the_prompt_shows_it_is_the_ledgers(conn, real, sent):
    conn.execute("INSERT INTO categories (id, name) VALUES ('h1', ?)", (real,))
    some = ids(conn, "debit_credit = 'debit'", 2)
    out = tools.action_input(conn, "set_category", {"transaction_ids": some, "category": sent})
    assert out["values"] == {"category": real}
    assert tools.action_input(conn, "create_subcategory", {"category": sent, "name": "A"})["parent_id"] == "h1"
    assert tools.action_input(conn, "create_rule", {"pattern": "tea", "category": sent})["category"] == real
    tools.action_input(conn, "set_category", {"transaction_ids": some, "category": "Travel"})
    conn.execute("UPDATE annotations SET category = ? WHERE transaction_id = ?", (real, some[0]))
    found = tools.run_read(conn, "search_payments", {"filter": {"categories": [sent]}})
    assert found["facts"]["count"] == 1
