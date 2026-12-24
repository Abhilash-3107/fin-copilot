"""The actions the assistant in the app is given: their list, the form a model is asked for
them, and the running of one call. `actions/agent.py` does the rest.

`NAMES` is the whole list. A name outside it is unknown here, whatever the registry holds:
the registry also has deletes, restores and settings.
"""
from __future__ import annotations

import sqlite3
from typing import Any

from finance_copilot.actions import ActionError, agent
from finance_copilot.chat.prompt import clean_name
from finance_copilot.chat.types import Tool
from finance_copilot.db.queries.common import UNCATEGORIZED
from finance_copilot.db.queries.payee import MAX_NAME_LENGTH, MAX_NOTE_LENGTH

NAMES = (
    # reads
    "get_overview", "search_payments", "summarise_payments", "get_payment", "list_recurring",
    "list_categories", "list_accounts", "list_rules", "get_sort_queue", "get_month_status",
    "list_people", "get_person", "list_groups", "get_group",
    # changes
    "set_category", "confirm_guess", "rename_payee", "rename_transaction", "add_note", "set_tags",
    "create_rule", "create_subcategory", "create_group", "add_to_group", "pair_movements",
)
MAX_ROWS_GIVEN = 40  # more would push the prompt out of a small model's window
# In place of the shared message, which tells an outside agent to use get_change: the chat
# has no such tool.
WAITING = "Waiting for the person to approve. Nothing has changed yet."

# The field that carries the new value. Left out, the action would clear the old one.
_NEW_VALUE = {"rename_payee": "name", "rename_transaction": "name", "add_note": "note", "set_tags": "tags"}

# What a model held to a grammar may write, at most: without a limit a small one can
# repeat itself until its tokens run out.
_MAX_IDS, _MAX_ITEMS, _MAX_TEXT = 100, 10, 200
_LONGEST = {("add_note", "note"): MAX_NOTE_LENGTH,
            ("rename_payee", "name"): MAX_NAME_LENGTH, ("rename_transaction", "name"): MAX_NAME_LENGTH}


def chat_tools(conn: sqlite3.Connection) -> list[Tool]:
    """The tools, in the order of NAMES. `conn` gives the category names a grammar offers."""
    offered = {t.name: t for t in agent.tools("chat", only=NAMES)}
    choices = _choices(conn)
    tools = []
    for name in NAMES:
        schema = _schema(offered[name].input_schema, _NEW_VALUE.get(name))
        tools.append(Tool(name, offered[name].summary, schema, _held(schema, name, "", choices)))
    return tools


def _schema(raw: dict, must: str | None) -> dict:
    if must:
        raw = {**raw, "required": [*raw.get("required", []), must]}
    schema = _plain(raw, raw.get("$defs", {}))
    schema.pop("description", None)  # the class's docstring, which is for the code
    if must:
        schema["properties"][must].pop("default", None)
    return schema


def _plain(schema: Any, defs: dict) -> Any:
    """A schema with each $ref written out, and without what an optional field need not
    say: that it may also be null. Validation still takes a null."""
    if isinstance(schema, list):
        return [_plain(v, defs) for v in schema]
    if not isinstance(schema, dict):
        return schema
    if "$ref" in schema:
        own = {k: v for k, v in schema.items() if k != "$ref"}
        return _plain({**defs[schema["$ref"].rsplit("/", 1)[-1]], **own}, defs)
    out = {k: v for k, v in schema.items() if k != "$defs"}
    if isinstance(out.get("description"), str):
        out["description"] = " ".join(out["description"].split())  # docstrings wrap
    if "properties" in out:
        required = out.get("required", [])
        out["properties"] = {
            name: _plain(one if name in required else _not_null(one), defs)
            for name, one in out["properties"].items()
        }
    for key in ("items", "anyOf"):
        if key in out:
            out[key] = _plain(out[key], defs)
    return out


def _not_null(schema: dict) -> dict:
    if "default" not in schema or schema["default"] is not None:
        return schema
    rest = {k: v for k, v in schema.items() if k not in ("default", "anyOf")}
    kinds = [k for k in schema.get("anyOf", []) if k != {"type": "null"}]
    if len(kinds) == 1:
        return {**kinds[0], **rest}
    return {**rest, "anyOf": kinds} if kinds else rest


def _choices(conn: sqlite3.Connection) -> dict[str, list[str]]:
    """The names each category field may take, as the prompt shows them. A filter may also
    ask for names that payments still carry and the list no longer has."""
    tree = conn.execute("SELECT name, parent_id FROM categories").fetchall()
    tops = [r["name"] for r in tree if r["parent_id"] is None]
    below = [r["name"] for r in tree if r["parent_id"] is not None]

    def carried(column: str) -> list[str]:
        return [r[0] for r in conn.execute(
            f"SELECT DISTINCT {column} FROM annotations WHERE {column} IS NOT NULL")]

    return {key: list(dict.fromkeys(filter(None, map(clean_name, names)))) for key, names in {
        "category": tops,
        "subcategory": below,
        "categories": [*tops, *carried("category"), UNCATEGORIZED],
        "subcategories": [*below, *carried("subcategory"), "Other"],
    }.items()}


def _held(schema: dict, tool: str, field: str, choices: dict[str, list[str]]) -> dict:
    """`schema` as a grammar holds it: category fields are a choice of the ledger's names,
    and lists and free text have a length limit. The model never reads this one."""
    out = dict(schema)
    if "properties" in out:
        out["properties"] = {
            name: _held(one, tool, name, choices) for name, one in out["properties"].items()}
    if "anyOf" in out:
        out["anyOf"] = [_held(one, tool, field, choices) for one in out["anyOf"]]
    if "items" in out:
        out["items"] = _held(out["items"], tool, field, choices)
    if out.get("type") == "array":
        out.setdefault("maxItems", _MAX_IDS if field == "transaction_ids" else _MAX_ITEMS)
    if out.get("type") == "string" and not {"enum", "const", "pattern", "format"} & out.keys():
        if names := choices.get(field):
            return {**out, "enum": names}
        out.setdefault("maxLength", _LONGEST.get((tool, field), _MAX_TEXT))
    return out


_CATEGORY_KEYS = ("category", "subcategory", "categories", "subcategories")


def _ledger_names(conn: sqlite3.Connection, arguments: dict) -> dict:
    """The arguments with each category named as the ledger names it: the model is shown a
    name cleaned and cut short, and sends back what it was shown."""
    names = [r[0] for r in conn.execute("SELECT DISTINCT name FROM categories")]
    shown: dict[str, list[str]] = {}
    for name in names:
        shown.setdefault(clean_name(name), []).append(name)

    def walk(key: str, value: Any) -> Any:
        if isinstance(value, dict):
            return {k: walk(k, v) for k, v in value.items()}
        if isinstance(value, list):
            return [walk(key, v) for v in value]
        if key in _CATEGORY_KEYS and isinstance(value, str) and value not in names:
            found = shown.get(value, [])
            return found[0] if len(found) == 1 else value
        return value

    return walk("", arguments)


def run(conn: sqlite3.Connection, name: str, arguments: dict, *, conversation_id: str | None = None) -> dict:
    """Run one call and answer with what the model is told. A change is kept waiting for
    the person, never made here. Raises ActionError."""
    if (field := _NEW_VALUE.get(name)) and field not in arguments:
        raise ActionError("invalid_input", f"{field}: say what it should be, or null to clear it.")
    result = agent.call(
        conn, name, _ledger_names(conn, arguments), actor="chat", origin="chat",
        conversation_id=conversation_id, only=NAMES)
    if (over := len(result.get("rows", ())) - MAX_ROWS_GIVEN) > 0:
        result["rows"] = result["rows"][:MAX_ROWS_GIVEN]
        result["more"] += over
    if result.get("status") == "waiting":
        result["message"] = WAITING
    return result
