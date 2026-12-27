"""The actions as an assistant meets them: the one door for external agents and chat.

    for tool in tools("mcp", mode="read"): ...
    call(conn, "search_payments", {"limit": 5}, actor="mcp:Codex", origin="mcp")

A read runs and answers with its Output as plain JSON values. A write never applies from
here: it becomes a request the person approves, or is applied because the person already
allowed exactly that (changes.propose_or_apply), and answers with a WriteAnswer. An
action may give assistants arguments of its own (`AgentInput`, `from_agent`).

`only` is the names a front door offers. Every other name is refused here, with the same
words as a name that does not exist.
"""
from __future__ import annotations

import calendar
import errno
import json
import logging
import re
import sqlite3
from collections.abc import Collection
from dataclasses import dataclass, field
from typing import Any, Literal

from fastapi import HTTPException
from pydantic import BaseModel

from finance_copilot import actions, changes, clock
from finance_copilot.actions.errors import ActionError
from finance_copilot.actions.read_app import asking_as
from finance_copilot.actions.registry import readable, schema_of, validate
from finance_copilot.db.queries.months import MONTH_PATTERN, MonthConflict
from finance_copilot.db.queries.statement_bin import BinError
from finance_copilot.db.queries.transactions import payment_months
from finance_copilot.db.restore_points import RestorePointError

logger = logging.getLogger(__name__)

ORIGINS = ("mcp", "chat")


class WriteAnswer(BaseModel):
    """What asking for a change answers, at once, without waiting for the person."""

    status: Literal["waiting", "applied", "unchanged"]
    change_id: str | None
    summary: str
    message: str


@dataclass(frozen=True)
class Tool:
    name: str
    summary: str
    input_schema: dict[str, Any]
    read_only: bool
    destructive: bool
    idempotent: bool
    tier: str | None  # None for a read
    action: actions.Action = field(repr=False)

    @property
    def output_schema(self) -> dict[str, Any]:
        """What a call answers. Built only when read: listing tools does not need it."""
        return self.action.output_schema if self.read_only else WriteAnswer.model_json_schema()


def tools(origin: str, mode: str = "change", *, only: Collection[str] | None = None) -> list[Tool]:
    """What `origin` ("mcp" or "chat") may call in `mode` ("read" or "change"), in a fixed
    order. "off" has no tools."""
    _check_offered(only)
    if mode == "off":
        return []
    return [
        _tool(a) for a in actions.actions()
        if (a.effect == "read" or mode == "change") and (only is None or a.name in only) and _has(origin, a)
    ]


def _has(origin: str, found: actions.Action) -> bool:
    return origin == "chat" or not found.chat_only


def _check_offered(only: Collection[str] | None) -> None:
    """A front door's list that names no action is a mistake in it, found at once."""
    if only is not None and (unknown := set(only) - {a.name for a in actions.actions()}):
        raise ValueError(f"no such actions: {', '.join(sorted(unknown))}")


def _tool(found: actions.Action) -> Tool:
    reads = found.effect == "read"
    return Tool(
        name=found.name,
        summary=found.summary,
        input_schema=schema_of(found.agent_input_model),
        read_only=reads,
        # A write that does not say is taken to be destructive and unsafe to repeat.
        destructive=not reads and found.destructive is not False,
        idempotent=reads or bool(found.idempotent),
        tier=None if reads else found.tier,
        action=found,
    )


def call(
    conn: sqlite3.Connection,
    name: str,
    arguments: dict | None,
    *,
    actor: str,
    origin: str,
    conversation_id: str | None = None,
    only: Collection[str] | None = None,
) -> dict:
    """Run one tool. Raises ActionError, and nothing else, with a message written for the
    assistant.

    Whether `origin` may call a write at all is its front door's check."""
    _check_offered(only)
    if origin not in ORIGINS or not (actor == "chat" if origin == "chat" else actor.startswith("mcp:")):
        raise ValueError(f"an assistant is chat or mcp:<name>, not {actor!r} from {origin!r}")
    try:
        if only is not None and name not in only:
            raise ActionError("unknown_action", f"There is no action called {name!r}.")
        found = actions.get_action(name)
        if not _has(origin, found):
            raise ActionError("unknown_action", f"There is no action called {name!r}.")
        if found.effect == "read":
            with asking_as(origin):
                data = _arguments(found, arguments, conn)
                return _for_reading(actions.run(conn, name, data).model_dump(mode="json", by_alias=True))
        return _write(conn, found, arguments, actor, conversation_id)
    except Exception as error:
        if conn.in_transaction:
            conn.rollback()
        raise _told(error, name) from None


def _arguments(found: actions.Action, arguments, conn: sqlite3.Connection | None = None) -> BaseModel:
    """The arguments, read with the slips in mind that small models make: null for an
    argument not meant counts as not given, an object or a list sent as JSON text is read
    as what it is, and a field put beside the object it belongs in is told where it goes.

    A month written as a name is read from the ledger (`_months_read`).

    For a write, empty text where nothing may stand clears it. A handler names the values
    it cannot do without (`needed`) and those that cannot be emptied (`unclearable`), each
    with the sentence that says so."""
    schema = schema_of(found.agent_input_model)
    defs = schema.get("$defs", {})
    fields = schema.get("properties", {})
    given = _unpacked(arguments, schema, defs)
    writes = found.effect == "write"
    if given is None or isinstance(given, dict):
        given = {name: value for name, value in (given or {}).items() if value is not None}
        if writes:
            for name, sentence in getattr(found.handler, "needed", {}).items():
                if name not in given:
                    raise ActionError("invalid_input", sentence)
            for name, value in given.items():
                if not isinstance(value, str) or value.strip() or name not in fields:
                    continue
                kinds = {kind.get("type") for kind in _kinds(fields[name], defs)}
                if "array" in kinds and "string" not in kinds:
                    raise ActionError(
                        "invalid_input", f"{name} takes a list. Send an empty list for none, or leave it out.")
                # Blank text clears only what text can be put in; a switch or a number
                # refuses it.
                if {"null", "string"} <= kinds:
                    if sentence := getattr(found.handler, "unclearable", {}).get(name):
                        raise ActionError("invalid_input", sentence)
                    given[name] = None
        if conn is not None:
            given = _months_read(conn, given)
        if isinstance(given.get("filter"), dict) and "transaction_ids" in given["filter"]:
            raise ActionError(
                "invalid_input", '"transaction_ids" goes outside "filter", not inside it: {"transaction_ids": [...]}')
    try:
        data = validate(found.agent_input_model, given)
    except ActionError as error:
        inside = {
            name: outer for outer, part in reversed(fields.items())
            for kind in _kinds(part, defs) for name in kind.get("properties", {})}
        hints = [
            f'"{name}" belongs inside "{inside[name]}": {{"{inside[name]}": {{"{name}": ...}}}}'
            for name in given or {} if name in inside and name not in fields]
        if hints:
            raise ActionError(error.code, "; ".join([error.message, *hints])) from None
        raise
    if found.name.startswith("update_") or found.name == "set_model":
        if not data.model_fields_set - set(schema.get("required", [])):
            raise ActionError("invalid_input", "Nothing to change. Give at least one new value.")
    return data


_MONTH_NUMBERS = {
    name: number
    for number, full in enumerate(
        ("january february march april may june july august september october november december").split(), 1)
    for name in (full, full[:3])
} | {"sept": 9}
_WRITTEN_MONTH = re.compile(  # "Feb", "Feb 2026", "Feb-2026", "2026 Feb"
    r"\s*(?:(?P<first>(?:19|20)[0-9]{2})[\s,-]+)?(?P<month>[A-Za-z]+)\.?(?:[\s,-]+(?P<last>(?:19|20)[0-9]{2}))?\s*")


def _months_read(conn: sqlite3.Connection, value: Any) -> Any:
    """`value` with every "month" given as a name ("February", "Feb 2026") written as
    YYYY-MM. Without a year it is the latest such month that has come and has
    transactions; a month still to come is never guessed."""
    if isinstance(value, list):
        return [_months_read(conn, v) for v in value]
    if not isinstance(value, dict):
        return value
    return {
        key: _month(conn, item) if key == "month" and isinstance(item, str) else _months_read(conn, item)
        for key, item in value.items()
    }


def _month(conn: sqlite3.Connection, written: str) -> str:
    if re.match(MONTH_PATTERN, written):
        return written
    found = _WRITTEN_MONTH.fullmatch(written)
    number = _MONTH_NUMBERS.get(found["month"].lower()) if found else None
    if number and (year := found["first"] or found["last"]):
        return f"{year}-{number:02d}"
    months = payment_months(conn)
    if not number:
        example = months[-1] if months else clock.today().strftime("%Y-%m")
        raise ActionError("invalid_input", f"Give a month as YYYY-MM, for example {example}.")
    this_month = clock.today().strftime("%Y-%m")
    if mine := [m for m in months if m[5:] == f"{number:02d}" and m <= this_month]:
        return mine[-1]
    span = f" They run from {months[0]} to {months[-1]}." if months else ""
    raise ActionError("not_found", f"There are no transactions in any {calendar.month_name[number]}.{span}")


def _kinds(schema: dict, defs: dict) -> list[dict]:
    """The schemas a value may follow, with references looked up."""
    if "$ref" in schema:
        return _kinds(defs[schema["$ref"].rsplit("/", 1)[-1]], defs)
    if "anyOf" in schema:
        return [kind for part in schema["anyOf"] for kind in _kinds(part, defs)]
    return [schema]


def _unpacked(value: Any, schema: dict, defs: dict) -> Any:
    """`value` with JSON text read where only an object or a list can stand. Where text may
    stand it stays as it is, and so does what cannot be read."""
    kinds = _kinds(schema, defs)
    if isinstance(value, str) and not any(k.get("type") == "string" for k in kinds):
        try:
            read = json.loads(value)
        except (ValueError, RecursionError):
            return value
        wanted = {dict: "object", list: "array"}.get(type(read))
        if wanted is None or not any(k.get("type") == wanted for k in kinds):
            return value
        value = read
    if isinstance(value, dict):
        fields = {name: part for kind in kinds for name, part in kind.get("properties", {}).items()}
        return {k: _unpacked(v, fields[k], defs) if k in fields else v for k, v in value.items()}
    return value


def _for_reading(value: Any) -> Any:
    """A read answer as an assistant gets it. Names, notes and bank lines hold nothing that
    cannot be seen, and nothing is cut. Whole numbers are written without decimals: a small
    model read 3196.0 as 31,960."""
    if isinstance(value, dict):
        cleaned: dict = {}
        for key, item in value.items():
            said = readable(key) if isinstance(key, str) else key
            # Two keys that clean to one must not lose a value: the second stays as it is.
            taken = said in cleaned or (said != key and said in value)
            cleaned[key if taken else said] = _for_reading(item)
        return cleaned
    if isinstance(value, list):
        return [_for_reading(v) for v in value]
    if isinstance(value, str):
        return readable(value)
    return int(value) if isinstance(value, float) and value.is_integer() else value


def _write(conn, found: actions.Action, arguments, actor: str, conversation_id: str | None) -> dict:
    data = _arguments(found, arguments, conn)
    from_agent = getattr(found.handler, "from_agent", None)
    if from_agent is not None:
        data = from_agent(conn, data)
    submitted = changes.propose_or_apply(
        conn, found.name, data, actor=actor, conversation_id=conversation_id)
    message = _message(submitted, "chat" if actor == "chat" else "mcp")
    if submitted.status == "waiting" and (
        found.name == "delete_all_data" or (found.name == "set_assistant_access" and data.mode == "off")
    ):
        message += " If it is approved, access is turned off and you will not be able to read the outcome."
    return WriteAnswer(
        status=submitted.status, change_id=submitted.change_id, summary=submitted.request or submitted.summary, message=message,
    ).model_dump(mode="json")


def _message(submitted, origin: str) -> str:
    if submitted.status == "waiting":
        # The chat shows the outcome itself and has no such tool.
        look = "Use get_change with this id to learn the outcome. " if origin == "mcp" else ""
        return (
            f"Waiting for approval in Unomic, change id {submitted.change_id}. The person decides "
            f"there. {look}Do not ask again."
        )
    if submitted.status == "applied":
        return (
            "Done at once: the person always allows this for this payee or thing, and for no other. "
            f"Change id {submitted.change_id}."
        )
    return "Nothing to change: it is already like that."


_NO_POINT = (
    "No restore point could be saved, so nothing was changed. The person should check the free space "
    "on their disk. A change that was waiting still waits: do not ask for it again."
)
_BUSY = "Unomic is busy. Try again in a moment."
_DISK_FULL = "The disk is full, so nothing was changed."
_FAILED = "That did not work. Unomic's log has the detail."


def _told(error: Exception, name: str) -> ActionError:
    """Any failure as an ActionError. Words from the app's own refusals are passed on;
    anything else could name a path or show a trace, so it is only logged."""
    if isinstance(error, ActionError):
        return error
    if isinstance(error, MonthConflict):
        return ActionError("month_closed", error.detail)
    if isinstance(error, BinError):
        return ActionError("conflict", error.detail)
    if isinstance(error, HTTPException) and isinstance(error.detail, str):
        return ActionError("conflict", error.detail)
    if isinstance(error, RestorePointError):
        logger.error("no restore point | tool=%r", name, exc_info=error)
        return ActionError("conflict", _NO_POINT)
    logger.error("an assistant's call failed | tool=%r", name, exc_info=error)
    if getattr(error, "errno", None) == errno.ENOSPC or (
            isinstance(error, sqlite3.OperationalError) and "disk is full" in str(error)):
        return ActionError("conflict", _DISK_FULL)
    busy = isinstance(error, sqlite3.OperationalError) and ("locked" in str(error) or "busy" in str(error))
    return ActionError("conflict", _BUSY if busy else _FAILED)
