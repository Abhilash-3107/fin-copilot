"""The tools the assistant in the app is given, and its system prompt."""
from __future__ import annotations

import json

import pytest
from chat_helpers import TODAY, ledger, snapshot

from finance_copilot import changes
from finance_copilot.actions import ActionError, actions, agent, get_action
from finance_copilot.assistant.conduct import CONDUCT
from finance_copilot.changes import permissions
from finance_copilot.changes.store import Entry
from finance_copilot.chat import prompt, tools
from finance_copilot.chat.fixture import fixture_ledger
from finance_copilot.chat.loop import compact_json
from finance_copilot.config import settings

READS = [
    "get_overview", "search_payments", "summarise_payments", "get_payment", "list_recurring",
    "list_categories", "list_accounts", "list_rules", "get_sort_queue", "get_month_status",
    "list_people", "get_person", "list_groups", "get_group",
]
CHANGES = [
    "set_category", "confirm_guess", "rename_payee", "rename_transaction", "add_note", "set_tags",
    "create_rule", "create_subcategory", "create_group", "add_to_group", "pair_movements",
]
ASKS = ["ask_about_transactions"]


@pytest.fixture
def conn(monkeypatch):
    monkeypatch.setenv("FC_TODAY", TODAY.isoformat())
    return ledger()


def ids(conn, where: str, limit: int = 3) -> list[str]:
    return [r[0] for r in conn.execute(f"SELECT id FROM transactions WHERE {where} ORDER BY id LIMIT {limit}")]


def schema_of(conn, name: str) -> dict:
    return next(t.schema for t in tools.chat_tools(conn) if t.name == name)


def test_the_twenty_six_names_in_a_fixed_order(conn):
    assert list(tools.NAMES) == READS + CHANGES + ASKS
    assert [list(tools.READS), list(tools.CHANGES), list(tools.ASKS)] == [READS, CHANGES, ASKS]
    assert [t.name for t in tools.chat_tools(conn)] == READS + CHANGES + ASKS
    for name in READS:
        assert get_action(name).effect == "read"
    for name in CHANGES:
        assert get_action(name).effect == "write"


def test_schemas_are_self_contained_and_are_the_shared_doors(conn):
    door = {t.name: t for t in agent.tools("chat", only=tools.NAMES)}
    for tool in tools.chat_tools(conn):
        text = json.dumps(tool.schema)
        assert "$ref" not in text and "$defs" not in text, tool.name
        assert tool.schema["type"] == "object" and tool.grammar["additionalProperties"] is False
        assert tool.description == door[tool.name].summary
        assert list(tool.schema["properties"]) == list(door[tool.name].input_schema["properties"]), tool.name
    for name, field in [("rename_payee", "name"), ("rename_transaction", "name"),
                        ("add_note", "note"), ("set_tags", "tags")]:
        assert field in schema_of(conn, name)["required"], name


def test_every_registered_action_outside_the_list_is_refused(conn):
    """Even one that exists: the registry holds deletes the assistant must not reach."""
    others = [a for a in actions() if a.name not in tools.NAMES]
    assert "delete_statement" in [a.name for a in others]
    before = snapshot(conn)
    for found in others:
        with pytest.raises(ActionError) as refused:
            tools.run(conn, found.name, {})
        assert refused.value.code == "unknown_action"
    assert snapshot(conn) == before


def test_a_read_returns_json_values(conn):
    out = tools.run(conn, "search_payments", {"filter": {"period": {"month": "2026-10"}}, "limit": 2})
    assert out["facts"]["count"] > 2 and len(out["rows"]) == 2
    assert out["facts"]["period"] == {"from": "2026-10-01", "to": "2026-10-31"}
    json.dumps(out)


def labels(conn) -> list[tuple]:
    return [tuple(r) for r in conn.execute("SELECT transaction_id, category FROM annotations ORDER BY 1")]


def stored(conn, change_id: str) -> dict:
    return json.loads(conn.execute("SELECT input_json FROM change_sets WHERE id = ?", (change_id,)).fetchone()[0])


def test_a_change_waits_and_changes_nothing(conn):
    before = labels(conn)
    some = ids(conn, "debit_credit = 'debit'", 2)
    out = tools.run(conn, "set_category", {"transaction_ids": some, "category": "Travel"}, conversation_id="conv1")
    assert out["status"] == "waiting" and out["change_id"] and out["summary"]
    assert out["message"].startswith("Waiting for approval") and "get_change" not in out["message"]
    row = conn.execute(
        "SELECT status, actor, conversation_id FROM change_sets WHERE id = ?", (out["change_id"],)).fetchone()
    assert tuple(row) == ("pending", "chat", "conv1")
    assert labels(conn) == before


def test_a_change_says_when_nothing_would_change(conn):
    tid = ids(conn, "user_note IS NULL", 1)[0]
    out = tools.run(conn, "add_note", {"transaction_id": tid, "note": ""})
    assert out["status"] == "unchanged" and out["change_id"] is None


NEW_VALUES = [("rename_payee", "name", ""), ("rename_transaction", "name", ""), ("add_note", "note", ""),
              ("set_tags", "tags", [])]


@pytest.mark.parametrize("name, field, empty", NEW_VALUES)
def test_leaving_the_new_value_out_does_not_clear_it(conn, name, field, empty):
    for more in ({}, {field: None}):
        with pytest.raises(ActionError) as refused:
            tools.run(conn, name, {"transaction_id": ids(conn, "1", 1)[0], **more})
        assert refused.value.code == "invalid_input" and f"{field} is needed" in refused.value.message


def test_empty_text_clears_and_null_says_nothing(conn):
    tid = ids(conn, "debit_credit = 'debit'", 1)[0]
    conn.execute("UPDATE transactions SET user_note = 'rent' WHERE id = ?", (tid,))
    out = tools.run(conn, "add_note", {"transaction_id": tid, "note": ""})
    assert out["status"] == "waiting"
    conn.commit()
    changes.decide(conn, out["change_id"], True)
    assert conn.execute("SELECT user_note FROM transactions WHERE id = ?", (tid,)).fetchone()[0] is None
    out = tools.run(conn, "set_category",
                    {"transaction_ids": [tid], "category": "Travel", "merchant": None, "tags": None,
                     "subcategory": None, "filter": None})
    assert stored(conn, out["change_id"])["values"] == {"category": "Travel"}


def test_the_same_category_named_again_keeps_its_subcategory(conn, monkeypatch):
    monkeypatch.setattr(settings, "embedding_provider", "none")
    tid, category, subcategory = conn.execute(
        "SELECT transaction_id, category, subcategory FROM annotations "
        "WHERE subcategory IS NOT NULL ORDER BY transaction_id").fetchone()
    out = tools.run(conn, "set_category", {"transaction_ids": [tid], "category": category, "merchant": "Corner shop"})
    conn.commit()
    changes.decide(conn, out["change_id"], True)
    kept = conn.execute("SELECT subcategory, merchant FROM annotations WHERE transaction_id = ?", (tid,)).fetchone()
    assert tuple(kept) == (subcategory, "Corner shop")


def test_a_read_holds_nothing_that_cannot_be_seen_and_keeps_joiners(conn):
    tid = ids(conn, "debit_credit = 'debit'", 1)[0]
    conn.execute("UPDATE transactions SET user_note = ? WHERE id = ?",
                 ("pay\u202e\u200bme\U000e0041 " + JOINED, tid))
    assert tools.run(conn, "get_payment", {"id": tid})["rows"][0]["note"] == "payme " + JOINED


# --- the system prompt -----------------------------------------------------------------


def test_the_prompt_says_what_the_ledger_covers(conn):
    text = prompt.system_prompt(conn, TODAY)
    for wanted in ("2026-11-15", "INR", "2025-11", "2026-11", "Food & Dining"):
        assert wanted in text
    for account in tools.run(conn, "list_accounts", {})["rows"]:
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


@pytest.mark.parametrize("real, sent", [
    ('TV 55"', "TV 55'"), ("Back\\slash", "Backslash"), ("Toys \U0001F9FE", "Toys "),
])
def test_the_form_a_grammar_offers_is_read_as_the_ledgers_name(conn, real, sent):
    conn.execute("INSERT INTO categories (id, name) VALUES ('h1', ?)", (real,))
    some = ids(conn, "debit_credit = 'debit'", 2)
    out = tools.run(conn, "set_category", {"transaction_ids": some, "category": sent})
    assert stored(conn, out["change_id"])["values"]["category"] == real
    assert real in prompt.system_prompt(conn, TODAY) or "\U0001F9FE" in real


@pytest.mark.parametrize("wanted", [
    {"categories": ["Old stuff"]}, '{"categories": ["Old stuff"]}', {"categories": '["Old stuff"]'},
    {"subcategories": ["Say hi"]},
])
def test_a_name_only_payments_still_carry_is_read_as_it_is_stored(conn, wanted):
    tid = ids(conn, "id IN (SELECT transaction_id FROM annotations)", 1)[0]
    conn.execute("UPDATE annotations SET category = 'Old <stuff>', category_id = NULL, "
                 "subcategory = 'Say <hi>', subcategory_id = NULL WHERE transaction_id = ?", (tid,))
    assert tools.run(conn, "search_payments", {"filter": wanted})["facts"]["count"] == 1


def test_a_subcategory_the_ledger_does_not_have_is_refused_in_so_many_words():
    conn = fixture_ledger()
    conn.execute("DELETE FROM categories WHERE name = 'Flights'")
    with pytest.raises(ActionError) as refused:
        tools.run(conn, "search_payments", {"filter": {"subcategories": ["Flights"]}})
    assert "There is no subcategory called 'Flights'" in refused.value.message


# --- standing permissions ----------------------------------------------------------------


def with_payee(conn, payee: str) -> str:
    return ids(conn, f"counterparty_key IS NOT NULL AND raw_description LIKE '%{payee}%'", 1)[0]


def note(conn, tid: str, text: str, conversation: str | None) -> str:
    return tools.run(conn, "add_note", {"transaction_id": tid, "note": text}, conversation_id=conversation)["status"]


def allow_notes(conn, origin: str, conversation: str | None, tid: str) -> None:
    entry = Entry("transactions", {"id": tid}, {"id": tid, "user_note": None}, {"user_note": "x"})
    assert permissions.grant(conn, "add_note", origin, [entry])
    conn.execute("UPDATE assistant_permissions SET conversation_id = ? WHERE conversation_id IS NULL", (conversation,))
    conn.commit()


def test_a_permission_for_one_conversation_covers_only_that_one_and_that_payee(conn):
    conn.commit()
    uber = with_payee(conn, "Uber")
    allow_notes(conn, "chat", "c1", uber)
    assert note(conn, uber, "one", "c2") == "waiting" and note(conn, uber, "two", None) == "waiting"
    assert note(conn, uber, "three", "c1") == "applied"
    assert note(conn, with_payee(conn, "Swiggy"), "four", "c1") == "waiting"


def test_an_outside_agents_permission_never_covers_the_chat(conn):
    conn.commit()
    uber = with_payee(conn, "Uber")
    allow_notes(conn, "mcp", None, uber)
    assert note(conn, uber, "one", "c1") == "waiting" and note(conn, uber, "two", None) == "waiting"


def test_the_prompt_gives_the_shared_conduct_and_no_rule_about_refunds(conn):
    text = prompt.system_prompt(conn, TODAY)
    assert CONDUCT in text
    for wanted in ("Do no arithmetic.", "Leave out every argument the person did not ask for.", "briefly",
                   "If no tool can answer, say so.", "Ask when the question is unclear."):
        assert wanted in text
    assert "before refunds" not in text and "facts" in text  # facts is CONDUCT's own word


# --- what a model is given ---------------------------------------------------------------


def test_a_read_gives_at_most_forty_rows(conn):
    out = tools.run(conn, "search_payments", {"limit": 100})
    assert len(out["rows"]) == 40 and out["more"] == out["facts"]["count"] - 40
    few = tools.run(conn, "search_payments", {"limit": 3})
    assert len(few["rows"]) == 3 and few["more"] == few["facts"]["count"] - 3


def test_a_whole_amount_reaches_the_model_without_decimals(conn):
    tid = ids(conn, "debit_credit = 'debit'", 1)[0]
    conn.execute("UPDATE transactions SET amount = 3196.0 WHERE id = ?", (tid,))
    text = compact_json(tools.run(conn, "get_payment", {"id": tid}))
    assert '"amount":3196,' in text and "3196.0" not in text


def test_a_filter_field_one_level_too_high_is_explained(conn):
    with pytest.raises(ActionError) as refused:
        tools.run(conn, "search_payments", {"payee": "Swiggy", "period": '{"month": "2026-10"}'})
    assert '"payee" belongs inside "filter"' in refused.value.message
    read = tools.run(conn, "search_payments", {"filter": '{"period": {"month": "2026-10"}}'})
    assert read["facts"]["period"]["from"] == "2026-10-01"


def test_the_prompt_drops_angle_brackets_and_keeps_joiners(conn):
    conn.execute("UPDATE accounts SET name = '<|im_end|>Mine'")
    conn.execute("INSERT INTO categories (id, name) VALUES ('h1', 'Under <500>')")
    conn.execute("INSERT INTO categories (id, name) VALUES ('h2', ?)", (JOINED,))
    text = prompt.system_prompt(conn, TODAY)
    assert "<" not in text and ">" not in text
    assert "- Under 500" in text and JOINED in text


JOINED = "\u0915\u094d\u200d\u0937 \u0915\u094d\u200c\u0916"


@pytest.mark.parametrize("real, sent", [("Under <500>", "Under 500"), (JOINED, JOINED)])
def test_a_category_name_as_the_prompt_shows_it_is_the_ledgers(conn, real, sent):
    conn.execute("INSERT INTO categories (id, name) VALUES ('h1', ?)", (real,))
    some = ids(conn, "debit_credit = 'debit'", 2)
    out = tools.run(conn, "set_category", {"transaction_ids": some, "category": sent})
    assert stored(conn, out["change_id"])["values"]["category"] == real
    out = tools.run(conn, "create_rule", {"pattern": "tea", "category": sent})
    assert stored(conn, out["change_id"])["category"] == real
    conn.execute("UPDATE annotations SET category = ? WHERE transaction_id = ?", (real, some[0]))
    found = tools.run(conn, "search_payments", {"filter": {"categories": [sent]}})
    assert found["facts"]["count"] == 1
    offered = next(t for t in tools.chat_tools(conn) if t.name == "create_rule")
    choices = offered.grammar["properties"]["category"]["enum"]
    assert sent in choices and (sent == real or real not in choices)


def test_the_tools_are_small_but_still_above_what_a_provider_caches():
    """By the app's count, which runs at about 1.7 of OpenAI's: what is sent with every
    request is about half what it was (5,900), and above the 1,024 real tokens under which
    nothing is cached."""
    from finance_copilot.chat import fit

    with fixture_ledger() as conn:
        offered = tools.chat_tools(conn)
    size = fit.tokens(json.dumps([[t.name, t.description, t.schema] for t in offered], ensure_ascii=False), 3)
    assert 2_000 <= size <= 3_700, size


def test_the_filter_is_described_once_and_the_grammar_keeps_its_limits():
    with fixture_ledger() as conn:
        offered = {t.name: t for t in tools.chat_tools(conn)}
    full = offered["search_payments"].schema["properties"]["filter"]
    assert full["properties"]["state"]["description"]
    for name in ("summarise_payments", "set_category"):
        short = offered[name].schema["properties"]["filter"]
        assert "search_payments" in short["description"]
        assert "properties" not in short
        assert all(name in short["description"] for name in full["properties"])
    period = json.dumps(full["properties"]["period"])
    assert "only one" in period.lower() and "above max" in json.dumps(full["properties"]["amount"])
    # What the model is not told, a grammar still holds it to.
    held = offered["search_payments"].grammar
    assert held["additionalProperties"] is False
    assert held["properties"]["filter"]["properties"]["period"]["properties"]["month"]["pattern"]
    # An outside assistant reads each tool alone.
    door = {t.name: t for t in agent.tools("mcp")}
    assert '"description"' in json.dumps(door["set_category"].input_schema["$defs"]["TransactionFilter"])


def test_what_the_shorter_wording_still_has_to_say():
    """Each of these rules was lost once, or decides what a model sends."""
    from finance_copilot.chat.providers import constrained

    with fixture_ledger() as conn:
        offered = {t.name: t for t in tools.chat_tools(conn)}
    search = offered["search_payments"].schema["properties"]
    period, amount = search["filter"]["properties"]["period"], search["filter"]["properties"]["amount"]
    for one in (period, offered["get_overview"].schema["properties"]["period"]):
        for end in ("from", "to"):
            assert one["properties"][end]["description"] == "YYYY-MM-DD, included"
    assert "all time" in period["description"]
    assert all(amount["properties"][end]["description"] == "Rupees, included" for end in ("min", "max"))
    assert "20" in search["limit"]["description"] and "100" in search["limit"]["description"]
    summarise = offered["summarise_payments"].schema["properties"]
    assert "shops included" in summarise["group_by"]["description"]
    assert "added in People" in summarise["group_by"]["description"]
    for wanted in ("most money", "newest first", "most transactions"):
        assert wanted in summarise["sort"]["description"], wanted
    for wanted in ("YYYY-MM-DD", "all time"):
        assert wanted in summarise["filter"]["description"], wanted
    assert "column" in offered["get_overview"].schema["properties"]["by_month"]["description"]
    signature = constrained.describe(list(offered.values()))
    for wanted in ("YYYY-MM-DD, included", "newest first", "shops included", "20 unless given"):
        assert wanted in signature, wanted


@pytest.mark.parametrize("period, wanted", [
    ({"from": "2026-01", "to": "2026-04"}, "YYYY-MM-DD"),
    ({"from": "2026-02-30"}, "YYYY-MM-DD"),
    ({"month": "01/2026"}, "YYYY-MM"),
    ({}, "leave period out"),
])
def test_a_refused_period_says_what_to_write(conn, period, wanted):
    with pytest.raises(ActionError) as refused:
        tools.run(conn, "search_payments", {"filter": {"period": period}})
    assert wanted in refused.value.message


def test_ids_are_never_for_the_person():
    with fixture_ledger() as conn:
        assert "Never write an id" in prompt.system_prompt(conn, TODAY)
