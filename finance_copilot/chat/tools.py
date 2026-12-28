"""The actions the assistant in the app is given: their list, the form a model is asked for
them, and the running of one call. `actions/agent.py` does the rest.

`NAMES` is the whole list. A name outside it is unknown here, whatever the registry holds:
the registry also has deletes, restores and settings.
"""
from __future__ import annotations

import json
import sqlite3
from typing import Any

from finance_copilot.actions import ActionError, agent
from finance_copilot.actions.registry import readable
from finance_copilot.actions.write_labels import NO_REAL_GUESS
from finance_copilot.chat.prompt import clean_name
from finance_copilot.chat.types import Tool
from finance_copilot.db.queries.annotations import waiting_ids
from finance_copilot.db.queries.app_settings import get_confidence_threshold
from finance_copilot.db.queries.payee import MAX_NAME_LENGTH

NAMES = (
    # reads
    "get_overview", "search_payments", "summarise_payments", "get_payment", "list_recurring",
    "list_categories", "list_accounts", "list_rules", "get_sort_queue", "get_month_status",
    "list_people", "get_person", "list_groups", "get_group",
    # changes
    "set_category", "confirm_guess", "rename_payee", "rename_transaction", "add_note", "set_tags",
    "create_rule", "create_subcategory", "create_group", "add_to_group", "pair_movements",
    # a question to the person: barred in "Only answers" as changes are
    "ask_about_transactions",
)
READS, CHANGES, ASKS = NAMES[:14], NAMES[14:25], NAMES[25:]
_ASK_THEM = "Use ask_about_transactions for that."
_GUESSES_WAIT = "None of these is without a category, but some have only a guess that waits to be checked (state guessed)."
_REACH = "The same filter in set_category reaches all of them; ids reach only those shown."
# Said to the grammar and checked by the action; a model reads a description instead.
_UNREAD = frozenset({
    "additionalProperties", "default", "format", "maxItems", "maxLength", "minLength", "maximum", "minimum",
    "pattern"})
# Arguments whose name, choices or format say all their description does.
_SAYS_ITSELF = frozenset({"direction", "tags"})
# Tools that take search_payments' filter are not told its fields again.
_SAME_FILTER = {"summarise_payments": " Left out: all.",
                "set_category": " Every transaction it matches: this or transaction_ids, not both."}
# In place of the door's words, which say "always allows" of a permission for one conversation too.
_ALLOWED = "Done at once: the person has allowed this, so it was not asked again. Change id {}."
MAX_ROWS_GIVEN = 40  # more would push the prompt out of a small model's window

# What a model held to a grammar may write, at most: without a limit a small one can
# repeat itself until its tokens run out.
_MAX_ITEMS = {"transaction_ids": 100, "accounts": 30, "categories": 30, "subcategories": 30, "tags": 30}
# llama.cpp refuses a grammar that nests past 256, and llama-cpp-python writes a string of
# up to N characters as N nested choices, so no length below may come near that.
_OTHER_ITEMS, _MAX_TEXT = 10, 200
_MAX_CATEGORY_ASKED = 60  # in a filter; the prompt cuts a name to this too
_LONGEST = {("rename_payee", "name"): MAX_NAME_LENGTH, ("rename_transaction", "name"): MAX_NAME_LENGTH}


def chat_tools(conn: sqlite3.Connection) -> list[Tool]:
    """The tools, in the order of NAMES. `conn` gives the category names a grammar offers."""
    offered = {t.name: t for t in agent.tools("chat", only=NAMES)}
    choices = _choices(conn)
    tools = []
    for name in NAMES:
        schema = _schema(offered[name].input_schema)
        held = _held(schema, name, "", choices)
        tools.append(Tool(name, offered[name].summary, _told(schema, name), held))
    return tools


def _told(schema: dict, tool: str) -> dict:
    """`schema` as a model is told it: without what only holds it, and with the filter's
    fields described once, in search_payments."""
    told = _without(schema, _UNREAD)
    _shorten(told)
    if tool in _SAME_FILTER:
        # Only the names: what goes in each is said once, in search_payments.
        fields = ", ".join(told["properties"]["filter"]["properties"])
        told["properties"]["filter"] = {
            "type": "object",
            "description": f"As search_payments' filter ({fields}). Dates are YYYY-MM-DD; no period is all "
                           f"time.{_SAME_FILTER[tool]}"}
    return told


def _shorten(schema: dict) -> None:
    for name, one in schema.get("properties", {}).items():
        if name in _SAYS_ITSELF and name != "tags" or name == "tags" and schema.get("description"):
            one.pop("description", None)
        _shorten(one)


def _without(schema: Any, keys: frozenset[str] | set[str]) -> Any:
    """`schema` without those keywords. A property may have such a name: it stays."""
    if isinstance(schema, list):
        return [_without(v, keys) for v in schema]
    if not isinstance(schema, dict):
        return schema
    return {
        k: {name: _without(one, keys) for name, one in v.items()} if k == "properties" else _without(v, keys)
        for k, v in schema.items() if k not in keys}


def _schema(raw: dict) -> dict:
    schema = _plain(raw, raw.get("$defs", {}))
    schema.pop("description", None)  # the class's docstring, which is for the code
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


_FIELDS = ("category", "subcategory", "categories", "subcategories")


def _categories(conn: sqlite3.Connection) -> tuple[list[str], list[str], list[str]]:
    """(categories, subcategories, names that only payments still carry)."""
    tree = conn.execute("SELECT name, parent_id FROM categories").fetchall()
    carried = [r[0] for r in conn.execute(
        "SELECT category FROM annotations WHERE category IS NOT NULL "
        "UNION SELECT subcategory FROM annotations WHERE subcategory IS NOT NULL")]
    return ([r["name"] for r in tree if r["parent_id"] is None],
            [r["name"] for r in tree if r["parent_id"] is not None], carried)


def _writable(name: str) -> str:
    """A shown name as llama.cpp can be made to write it in a choice: its converter does
    not escape a backslash or a quote rightly, and cannot write past U+FFFF."""
    return "".join(c for c in name.replace('"', "'") if c != "\\" and ord(c) <= 0xFFFF)


def _choices(conn: sqlite3.Connection) -> dict[str, list[str]]:
    """The names a stored category may take, as a grammar offers them. A field where two
    names would look alike is left out, and so is free text."""
    tops, below, _ = _categories(conn)
    choices = {}
    for field, names in (("category", tops), ("subcategory", below)):
        offered = [_writable(clean_name(n)) for n in names]
        if offered and all(offered) and len(set(offered)) == len(set(names)):
            choices[field] = list(dict.fromkeys(offered))
    return choices


def _held(schema: dict, tool: str, field: str, choices: dict[str, list[str]], in_filter: bool = False) -> dict:
    """`schema` as a grammar holds it: a category that will be stored is a choice of the
    ledger's names, and lists and free text have a length limit. The model never reads this
    one. In a filter a category is free text, so that the model can ask for one that is not
    there and be told so."""
    out = dict(schema)
    in_filter = in_filter or field == "filter"
    if "properties" in out:
        out["properties"] = {
            name: _held(one, tool, name, choices, in_filter) for name, one in out["properties"].items()}
    if "anyOf" in out:
        out["anyOf"] = [_held(one, tool, field, choices, in_filter) for one in out["anyOf"]]
    if "items" in out:
        out["items"] = _held(out["items"], tool, field, choices, in_filter)
    if out.get("type") == "array":
        out.setdefault("maxItems", _MAX_ITEMS.get(field, _OTHER_ITEMS))
    if out.get("type") == "string" and not {"enum", "const", "pattern", "format"} & out.keys():
        if not in_filter and (names := choices.get(field)):
            return {**out, "enum": names}
        if field in _FIELDS:
            out["maxLength"] = _MAX_CATEGORY_ASKED
        else:
            out.setdefault("maxLength", _LONGEST.get((tool, field), _MAX_TEXT))
    return out


def _ledger_names(conn: sqlite3.Connection, arguments: dict) -> dict:
    """The arguments with each category named as the ledger names it: a model is shown a
    name cleaned and cut short (in the prompt), without what cannot be seen (in a result) or
    as a grammar can write it, and sends that back."""
    tops, below, carried = _categories(conn)
    real = {*tops, *below, *carried}
    shown: dict[str, set[str]] = {}
    for name in real:
        for form in (readable(name), clean_name(name), _writable(clean_name(name))):
            shown.setdefault(form, set()).add(name)

    def walk(key: str, value: Any) -> Any:
        if isinstance(value, str) and key in ("filter", "categories", "subcategories") and value[:1] in "{[":
            try:  # sent as JSON text, which `call` reads too
                value = json.loads(value)
            except (ValueError, RecursionError):
                return value
        if isinstance(value, dict):
            return {k: walk(k, v) for k, v in value.items()}
        if isinstance(value, list):
            return [walk(key, v) for v in value]
        if key in _FIELDS and isinstance(value, str) and value not in real:
            found = shown.get(value, ())
            return next(iter(found)) if len(found) == 1 else value
        return value

    return walk("", arguments)


def _guesses_wait(conn: sqlite3.Connection, arguments: dict, only: tuple[str, ...]) -> bool:
    """Whether a search for what is unsorted, which found nothing, would find guesses."""
    asked = _ledger_names(conn, arguments).get("filter")
    if not isinstance(asked, dict) or asked.get("state") != "unsorted":
        return False
    again = {"filter": {**asked, "state": "guessed"}, "limit": 1}
    return bool(agent.call(conn, "search_payments", again, actor="chat", origin="chat", only=only)["rows"])


def left_to_check(conn: sqlite3.Connection, name: str, arguments: dict, result: dict) -> list[str]:
    """The transactions a look at what waits to be checked was about: a month's, the queue's
    or those a search for them found. None for any other look."""
    if name == "get_month_status":
        return month_left(conn, [result["facts"]["month"]]) if result["facts"]["state"] != "closed" else []
    if name == "get_sort_queue":
        return [tid for row in result["rows"] for tid in row["payment_ids"]]
    asked = _ledger_names(conn, arguments).get("filter") if name == "search_payments" else None
    if isinstance(asked, str):
        try:
            asked = json.loads(asked)
        except (ValueError, RecursionError):
            return []
    if not isinstance(asked, dict) or asked.get("state") not in ("guessed", "unsorted"):
        return []
    # All of them, up to what one block asks about: the model may have asked for a few.
    every = {"filter": asked, "limit": _MAX_ITEMS["transaction_ids"]}
    found = agent.call(conn, name, every, actor="chat", origin="chat", only=READS)
    return [row["id"] for row in found["rows"]]


def month_left(conn: sqlite3.Connection, months: list[str]) -> list[str]:
    """The transactions of these months that wait to be checked, latest first."""
    ids = [row[0] for row in conn.execute(
        f"SELECT id FROM transactions WHERE substr(txn_date, 1, 7) IN ({', '.join('?' * len(months))}) "
        "ORDER BY txn_date DESC, id DESC", months)]
    waiting = waiting_ids(conn, get_confidence_threshold(conn), ids)
    return [tid for tid in ids if tid in waiting]


def run(
    conn: sqlite3.Connection, name: str, arguments: dict, *, conversation_id: str | None = None,
    only: tuple[str, ...] = NAMES, asked: list[str] | None = None,
) -> dict:
    """Run one call and answer with what the model is told. A change waits for the person,
    or is made because they allowed exactly that. The ids a question is asked about are added to
    `asked` and kept from the model. Raises ActionError."""
    try:
        result = agent.call(
            conn, name, _ledger_names(conn, arguments), actor="chat", origin="chat",
            conversation_id=conversation_id, only=only)
    except ActionError as error:
        if error.extra.get("reason") != NO_REAL_GUESS:
            raise
        raise ActionError(error.code, f"{error.message} {_ASK_THEM}") from None
    if name in ASKS:
        ids = result.pop("transaction_ids")
        if asked is not None:
            asked.extend(ids)
    if name in CHANGES and result["status"] == "applied":
        result["message"] = _ALLOWED.format(result["change_id"])
    # A model that can change things would name the rows it sees, and miss the rest.
    if name == "search_payments" and result["more"] + max(len(result["rows"]) - MAX_ROWS_GIVEN, 0) \
            and "set_category" in only:
        result["note"] = _REACH
    if name == "search_payments" and not result["rows"] and _guesses_wait(conn, arguments, only):
        result["note"] = _GUESSES_WAIT
    if (over := len(result.get("rows", ())) - MAX_ROWS_GIVEN) > 0:
        result["rows"] = result["rows"][:MAX_ROWS_GIVEN]
        result["more"] += over
    return result
