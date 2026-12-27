"""Every tool's schema must turn into a grammar: llama-cpp answers one it cannot convert
with "any JSON" and says nothing."""
from __future__ import annotations

import json
import re

import pytest
from chat_helpers import ledger

from finance_copilot.chat.providers import constrained
from finance_copilot.chat.tools import NAMES, chat_tools
from finance_copilot.db.queries.payee import MAX_NAME_LENGTH

# What the converters in llama.cpp (Ollama) and llama-cpp-python both turn into rules.
_UNDERSTOOD = {
    "type", "properties", "required", "additionalProperties", "description", "enum", "const", "items",
    "anyOf", "default", "format", "pattern", "minimum", "maximum", "minLength", "maxLength", "minItems",
    "maxItems",
}


def _walk(schema, path):
    unknown = set(schema) - _UNDERSTOOD
    assert not unknown, f"{path}: {unknown}"
    assert set(schema) & {"type", "anyOf", "enum", "const"}, f"{path} would accept any JSON"
    # llama.cpp's grammar parser does not know \d, \s or \w, and drops the whole grammar.
    assert "\\" not in schema.get("pattern", ""), f"{path}: write the class out, as in [0-9]"
    if schema.get("type") == "object":
        assert schema.get("additionalProperties") is False, path
    if schema.get("type") == "array":
        _walk(schema["items"], f"{path}[]")
    for name, one in schema.get("properties", {}).items():
        _walk(one, f"{path}.{name}")
    for one in schema.get("anyOf", []):
        _walk(one, f"{path}|")


@pytest.fixture(scope="module")
def offered():
    return {t.name: t for t in chat_tools(ledger())}


def held(offered, name: str, *path: str) -> dict:
    """The grammar's schema of one argument, past the choice of null and into lists by "[]"."""
    def real(schema):
        return next((s for s in schema.get("anyOf", []) if s.get("type") != "null"), schema)

    schema = offered[name].grammar
    for step in path:
        schema = real(schema["items"] if step == "[]" else schema["properties"][step])
    return schema


@pytest.mark.parametrize("name", NAMES)
def test_the_schema_uses_only_what_a_grammar_can_hold(offered, name):
    # What a grammar is made of. What a model is told (`schema`) is shorter.
    _walk(offered[name].grammar, name)


def test_a_stored_category_is_a_choice_of_the_ledgers_names(offered):
    tops = held(offered, "set_category", "category")["enum"]
    assert "Food & Dining" in tops and "Transport" in tops
    assert "Groceries" in held(offered, "set_category", "subcategory")["enum"]
    assert held(offered, "create_rule", "category")["enum"] == tops
    assert held(offered, "create_rule", "subcategory")["enum"]


def test_a_filter_takes_any_category_name(offered):
    for name in ("search_payments", "summarise_payments", "set_category"):
        for field in ("categories", "subcategories"):
            one = held(offered, name, "filter", field, "[]")
            assert "enum" not in one and one["maxLength"] == 60


def test_the_new_name_of_a_subcategory_stays_free(offered):
    assert "enum" not in held(offered, "create_subcategory", "name")


def test_lists_and_free_text_have_a_limit(offered):
    assert held(offered, "set_category", "transaction_ids")["maxItems"] == 100
    assert held(offered, "confirm_guess", "transaction_ids")["maxItems"] == 100
    assert held(offered, "set_tags", "tags")["maxItems"] == 30
    for field in ("accounts", "categories", "subcategories", "tags"):
        assert held(offered, "search_payments", "filter", field)["maxItems"] == 30
    assert held(offered, "search_payments", "filter", "payee")["maxLength"] == 200
    # Shorter than a note may be: see the next test.
    assert held(offered, "add_note", "note")["maxLength"] == 200
    assert held(offered, "rename_payee", "name")["maxLength"] == MAX_NAME_LENGTH


def test_no_length_comes_near_what_llama_cpp_can_nest(offered):
    """llama.cpp refuses a grammar that nests past 256, and a string of up to N characters
    nests N deep. This one needs no llama-cpp-python, so it runs everywhere."""
    lengths = [int(n) for tool in offered.values() for n in
               re.findall(r'"maxLength": (\d+)', json.dumps(tool.grammar))]
    assert lengths and max(lengths) <= 200


# A quote, a backslash and a character past U+FFFF: llama-cpp-python's converter cannot
# write them into a choice, and the first stops the whole grammar from being read.
AWKWARD = ['TV 55"', "Back\\slash", "Toys \U0001F9FE", "a\\n", "end\\"]


def awkward_ledger():
    conn = ledger()
    for i, name in enumerate(AWKWARD):
        conn.execute("INSERT INTO categories (id, name) VALUES (?, ?)", (f"odd{i}", name))
    conn.commit()
    return conn


def test_an_awkward_name_is_offered_in_a_form_a_grammar_can_hold():
    tools = {t.name: t for t in chat_tools(awkward_ledger())}
    offered_names = held(tools, "set_category", "category")["enum"]
    assert {"TV 55'", "Backslash", "Toys ", "an", "end"} <= set(offered_names)
    assert not any(c in name for name in offered_names for c in '"\\\U0001F9FE')


def test_two_names_with_one_form_leave_the_field_free():
    conn = ledger()
    conn.execute("INSERT INTO categories (id, name) VALUES ('p1', 'TV 5\"')")
    conn.execute("INSERT INTO categories (id, name) VALUES ('p2', \"TV 5'\")")
    tools = {t.name: t for t in chat_tools(conn)}
    assert "enum" not in held(tools, "set_category", "category")
    assert "enum" in held(tools, "set_category", "subcategory")


def test_the_model_reads_none_of_it(offered):
    text = constrained.describe(list(offered.values()))
    assert "Food & Dining" not in text
    for tool in offered.values():
        assert "maxItems" not in json.dumps(tool.schema)
    union = json.dumps(constrained.schema_for(list(offered.values())))
    assert "Food & Dining" in union and "maxItems" in union


@pytest.fixture(scope="module")
def grammar():
    """The schema as llama.cpp's own parser takes it, which needs no model."""
    pytest.importorskip("llama_cpp", reason="llama-cpp-python is the local-llm extra; it holds the converter")
    from llama_cpp import llama_cpp
    from llama_cpp.llama_grammar import LlamaGrammar, json_schema_to_gbnf

    def convert(schema: dict) -> str:
        made = LlamaGrammar.from_json_schema(json.dumps(schema), verbose=False)
        sampler = llama_cpp.llama_sampler_init_grammar(None, made._grammar.encode(), made._root.encode())
        assert sampler, "llama.cpp cannot parse this grammar"
        llama_cpp.llama_sampler_free(sampler)
        return json_schema_to_gbnf(json.dumps(schema))

    return convert


def test_the_parser_refuses_what_it_cannot_read(grammar):
    with pytest.raises(AssertionError, match="cannot parse"):
        grammar({"type": "string", "pattern": "^\\d{4}$"})


@pytest.mark.parametrize("name", NAMES)
def test_each_tool_converts(grammar, offered, name):
    grammar(offered[name].grammar)


def test_the_union_converts(grammar, offered):
    rules = grammar(constrained.schema_for(list(offered.values())))
    for name in NAMES:
        assert name in rules


def test_awkward_names_convert(grammar):
    grammar(constrained.schema_for(chat_tools(awkward_ledger())))


def test_the_union_converts_with_sixty_categories(grammar):
    conn = ledger()
    for i in range(60):
        conn.execute("INSERT INTO categories (id, name) VALUES (?, ?)", (f"x{i}", f"Category number {i} & more"))
    grammar(constrained.schema_for(chat_tools(conn)))
