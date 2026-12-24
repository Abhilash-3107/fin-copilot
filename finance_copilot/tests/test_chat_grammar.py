"""Every tool's schema must turn into a grammar: llama-cpp answers one it cannot convert
with "any JSON" and says nothing."""
from __future__ import annotations

import json

import pytest

from finance_copilot.chat.providers import constrained
from finance_copilot.chat.tools import chat_tools

# What the converters in llama.cpp (Ollama) and llama-cpp-python both turn into rules.
_UNDERSTOOD = {
    "type", "properties", "required", "additionalProperties", "description", "enum", "const", "items",
    "anyOf", "default", "format", "pattern", "minimum", "maximum", "minLength", "maxLength", "minItems",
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


@pytest.mark.parametrize("tool", chat_tools(), ids=lambda t: t.name)
def test_the_schema_uses_only_what_a_grammar_can_hold(tool):
    _walk(tool.schema, tool.name)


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


@pytest.mark.parametrize("tool", chat_tools(), ids=lambda t: t.name)
def test_each_tool_converts(grammar, tool):
    grammar(tool.schema)


def test_the_union_converts(grammar):
    rules = grammar(constrained.schema_for(chat_tools()))
    for name in (t.name for t in chat_tools()):
        assert name in rules
