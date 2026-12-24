"""The actions the assistant in the app is given, in the form a model is asked for them.

`NAMES` is the whole list. A name outside it is unknown here, whatever the registry holds:
the registry also has deletes, restores and settings.

The adapted inputs, `action_input` and `propose` stand in for `actions/agent.py` (R8), which
becomes the one door for tools; delete them then.
"""
from __future__ import annotations

import sqlite3
from dataclasses import replace
from types import SimpleNamespace
from typing import Any

from pydantic import BaseModel, Field

from finance_copilot import changes
from finance_copilot.actions import ActionError, get_action, parse_input, run
from finance_copilot.actions.filters import Text, TransactionFilter
from finance_copilot.actions.registry import Action, ActionInput, _untitled
from finance_copilot.chat.prompt import clean_name
from finance_copilot.chat.types import Tool
from finance_copilot.db.queries.annotations import guess_condition
from finance_copilot.db.queries.app_settings import get_confidence_threshold
from finance_copilot.db.queries.common import dump_string_list
from finance_copilot.db.queries.transactions import list_transactions

NAMES = (
    # reads
    "get_overview", "search_payments", "summarise_payments", "get_payment", "list_recurring",
    "list_categories", "list_accounts", "list_rules", "get_sort_queue", "get_month_status",
    "list_people", "get_person", "list_groups", "get_group",
    # changes
    "set_category", "confirm_guess", "rename_payee", "rename_transaction", "add_note", "set_tags",
    "create_rule", "create_subcategory", "create_group", "add_to_group", "pair_movements",
)
MAX_TRANSACTIONS = 500
MAX_ROWS_GIVEN = 40  # more would push the prompt out of a small model's window
WAITING = "Waiting for the person to approve. Nothing has changed yet."

_BEFORE_REFUNDS = (
    "Totals are before refunds; for what was spent, use get_overview, which has each category's "
    "spending in its rows."
)

# Only where a model could not tell the tools apart, or use one, from the action's summary.
_DESCRIPTIONS = {
    "get_overview": (
        "The figures for one period: money in, out, invested and kept, spending by category after "
        "refunds, the change from the month before, and what is left to categorise. Use it for what was "
        "spent, earned or kept."
    ),
    "search_payments": (
        "List the transactions that match, with their ids, how many there are and their total in and out. "
        + _BEFORE_REFUNDS
    ),
    "summarise_payments": (
        "Totals and counts of the transactions that match, grouped by category, payee, month, account "
        "or person. Rows come largest amount first; months come newest first. " + _BEFORE_REFUNDS
    ),
    "set_category": "File transactions under a category. Name them with transaction_ids or with filter, not both.",
    "confirm_guess": "Accept the guessed category of transactions as correct, without changing it",
    "rename_payee": "Give a payee a new name, shown on every transaction to it. Name any one of its transactions.",
    "rename_transaction": "Name one transaction only; the payee's other transactions keep their name",
    "set_tags": "Replace the tags on one transaction",
    "create_rule": (
        "Add a rule that categorises transactions arriving from now on by a word or phrase. It does not "
        "change the ones already there."
    ),
    "create_subcategory": "Add a subcategory under an existing category",
    "add_to_group": "Add one transaction to an existing group, from list_groups",
}

# The field that carries the new value. Left out, the action would clear the old one.
_NEW_VALUE = {"rename_payee": "name", "rename_transaction": "name", "add_note": "note", "set_tags": "tags"}


class _SetCategory(ActionInput):
    transaction_ids: list[Text] | None = Field(None, description="Ids from search_payments")
    filter: TransactionFilter | None = Field(None, description="Every transaction that matches")
    category: Text
    subcategory: Text | None = None


class _ConfirmGuess(ActionInput):
    transaction_ids: list[Text] = Field(min_length=1, description="Transactions that have a guess")


class _CreateSubcategory(ActionInput):
    category: Text = Field(description="The category's name")
    name: Text


def _unknown_ids(conn: sqlite3.Connection, ids: list[str]) -> list[str]:
    return [r[0] for r in conn.execute(
        "SELECT value FROM json_each(?) WHERE value NOT IN (SELECT id FROM transactions)",
        (dump_string_list(ids),))]


def _checked_ids(conn: sqlite3.Connection, ids: list[str]) -> list[str]:
    ids = list(dict.fromkeys(ids))
    if len(ids) > MAX_TRANSACTIONS:
        raise _too_many()
    if unknown := _unknown_ids(conn, ids):
        raise ActionError("not_found", f"There is no transaction with the id {', '.join(unknown[:5])}.")
    return ids


def _too_many() -> ActionError:
    return ActionError(
        "invalid_input",
        f"One change takes at most {MAX_TRANSACTIONS} transactions. Narrow the filter, for example to one month.",
    )


def _set_category(conn: sqlite3.Connection, inp: _SetCategory) -> dict:
    if bool(inp.transaction_ids) == (inp.filter is not None):
        raise ActionError("invalid_input", "Give transaction_ids or filter, one of the two.")
    if inp.filter is None:
        ids = _checked_ids(conn, inp.transaction_ids)
    else:
        query = inp.filter.query(conn)
        if not any(value is not None for value in query.values()):
            raise ActionError("invalid_input", "That filter matches every transaction. Say which ones.")
        ids = [r["id"] for r in list_transactions(conn, limit=MAX_TRANSACTIONS + 1, **query)]
        if not ids:
            raise ActionError("not_found", "No transactions match that filter.")
        if len(ids) > MAX_TRANSACTIONS:
            raise _too_many()
    values = {"category": inp.category}
    if inp.subcategory:
        values["subcategory"] = inp.subcategory
    return {"transaction_ids": ids, "values": values}


def _confirm_guess(conn: sqlite3.Connection, inp: _ConfirmGuess) -> dict:
    ids = _checked_ids(conn, inp.transaction_ids)
    condition, params = guess_condition(get_confidence_threshold(conn))
    guesses = {
        r["id"]: {"transaction_id": r["id"], "category": r["category"], "subcategory": r["subcategory"]}
        for r in conn.execute(
            "SELECT t.id, a.category, a.subcategory FROM transactions t "
            "LEFT JOIN annotations a ON a.transaction_id = t.id "
            f"WHERE t.id IN (SELECT value FROM json_each(?)) AND {condition}",
            (dump_string_list(ids), *params),
        )
    }
    if without := [i for i in ids if i not in guesses]:
        raise ActionError(
            "conflict",
            f"There is no guess waiting on {', '.join(without[:5])}. get_sort_queue lists what is waiting.",
        )
    return {"items": [guesses[i] for i in ids]}


def _create_subcategory(conn: sqlite3.Connection, inp: _CreateSubcategory) -> dict:
    for row in conn.execute("SELECT id, name FROM categories WHERE parent_id IS NULL"):
        if row["name"].casefold() == inp.category.casefold():
            return {"parent_id": row["id"], "name": inp.name}
    raise ActionError("not_found", f"There is no category called {inp.category!r}. list_categories has the names.")


# name -> (what the model sends, how it becomes the action's input)
_ADAPTED = {
    "set_category": (_SetCategory, _set_category),
    "confirm_guess": (_ConfirmGuess, _confirm_guess),
    "create_subcategory": (_CreateSubcategory, _create_subcategory),
}


def _plain(schema: Any, defs: dict) -> Any:
    """An untitled schema with each $ref written out, and without what an optional field
    need not say: that it may also be null. Validation still takes a null."""
    if isinstance(schema, list):
        return [_plain(v, defs) for v in schema]
    if not isinstance(schema, dict):
        return schema
    if "$ref" in schema:
        own = {k: v for k, v in schema.items() if k != "$ref"}
        return _plain({**defs[schema["$ref"].rsplit("/", 1)[-1]], **own}, defs)
    out = {k: v for k, v in schema.items() if k != "$defs"}
    if isinstance(out.get("pattern"), str):
        # llama.cpp cannot parse \d, and drops the whole grammar that holds it.
        out["pattern"] = out["pattern"].replace("\\d", "[0-9]")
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


def _schema(name: str) -> dict:
    if name in _ADAPTED:
        raw = _untitled(_ADAPTED[name][0].model_json_schema())
    else:
        raw = get_action(name).input_schema
    defs = raw.get("$defs", {})
    schema = _plain(raw, defs)
    schema.pop("description", None)  # the class's docstring, which is for the code
    if field := _NEW_VALUE.get(name):
        schema["required"] = [*schema["required"], field]
        schema["properties"][field] = {
            k: v for k, v in schema["properties"][field].items() if k != "default"
        }
        if "anyOf" not in schema["properties"][field]:
            kind = schema["properties"][field]
            schema["properties"][field] = {"anyOf": [kind, {"type": "null"}]}
    return schema


def chat_tools() -> list[Tool]:
    """The tools, in the order of NAMES."""
    return [Tool(name, _DESCRIPTIONS.get(name, get_action(name).summary), _schema(name)) for name in NAMES]


def offered(name: str) -> Action:
    """The action behind a tool name. Unknown unless the name is in NAMES."""
    if name not in NAMES:
        raise ActionError("unknown_action", f"There is no tool called {name!r}.")
    return get_action(name)


_CATEGORY_KEYS = ("category", "subcategory", "categories")


def _ledger_names(conn: sqlite3.Connection, arguments: dict) -> dict:
    """The arguments with each category named as the ledger names it: the prompt shows a
    name cleaned and cut short, and the model sends back what it was shown."""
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


def run_read(conn: sqlite3.Connection, name: str, arguments: dict) -> dict:
    """Run a read and return its answer as JSON values. Raises ActionError."""
    if offered(name).effect != "read":
        raise ActionError("unknown_action", f"{name!r} changes things, so it cannot be run as a read.")
    out: BaseModel = run(conn, name, _ledger_names(conn, arguments))
    result = out.model_dump(mode="json", by_alias=True)
    if (over := len(result["rows"]) - MAX_ROWS_GIVEN) > 0:
        result["rows"] = result["rows"][:MAX_ROWS_GIVEN]
        result["more"] += over
    return result


def action_input(conn: sqlite3.Connection, name: str, arguments: dict) -> dict:
    """A change's arguments as the action's own input, with the transactions it is about
    fixed now. Reads only. Raises ActionError."""
    found = offered(name)
    if found.effect != "write":
        raise ActionError("unknown_action", f"{name!r} is not a change.")
    if field := _NEW_VALUE.get(name):
        if field not in arguments:
            raise ActionError("invalid_input", f"{field}: say what it should be, or null to clear it.")
    arguments = _ledger_names(conn, arguments)
    if name in _ADAPTED:
        model, adapt = _ADAPTED[name]
        return adapt(conn, parse_input(replace(found, handler=SimpleNamespace(Input=model)), arguments))
    return parse_input(found, arguments).model_dump(mode="json", by_alias=True, exclude_unset=True)


def propose(conn: sqlite3.Connection, name: str, arguments: dict, *, actor: str = "chat") -> dict:
    """Keep a change as waiting for the person's approval: what the model is told.
    Nothing in the ledger changes. Raises ActionError."""
    _, change_id = changes.propose(conn, name, action_input(conn, name, arguments), actor=actor)
    if change_id is None:
        return {"status": "unchanged", "change_id": None, "summary": "", "message": "Nothing would change."}
    summary = conn.execute("SELECT summary FROM change_sets WHERE id = ?", (change_id,)).fetchone()[0]
    return {"status": "waiting", "change_id": change_id, "summary": summary, "message": WAITING}
