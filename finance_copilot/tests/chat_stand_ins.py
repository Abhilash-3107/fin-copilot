"""Stand-ins for chat.tools, chat.prompt and chat.loop, used only while those are not in the
tree. They do what the plan says of them, as little of it as the check's tests need."""
from __future__ import annotations

import importlib.util
import json
import sys
import time
import types

from finance_copilot import actions, changes
from finance_copilot.chat.types import (
    Message,
    Reply,
    Tool,
    ToolFinished,
    ToolStarted,
    TurnDone,
    Usage,
)
from finance_copilot.pipeline.llm import LLMTimeout

NAMES = (
    "get_overview", "search_payments", "summarise_payments", "get_payment", "list_recurring",
    "list_categories", "list_accounts", "list_rules", "get_sort_queue", "get_month_status",
    "list_people", "get_person", "list_groups", "get_group",
    "set_category", "confirm_guess", "rename_payee", "rename_transaction", "add_note", "set_tags",
    "create_rule", "create_subcategory", "create_group", "add_to_group", "pair_movements",
)


def _chat_tools():
    return [Tool(n, actions.get_action(n).summary, actions.get_action(n).input_schema) for n in NAMES]


def _run_read(conn, name, arguments):
    return actions.run(conn, name, arguments).model_dump(mode="json", by_alias=True)


def _action_input(conn, name, arguments):
    if name != "set_category":
        return arguments
    ids = arguments.get("transaction_ids")
    if ids is None:
        found = _run_read(conn, "search_payments", {"filter": arguments["filter"], "limit": 100})
        ids = [r["id"] for r in found["rows"]]
    values = {k: arguments[k] for k in ("category", "subcategory") if arguments.get(k)}
    return {"transaction_ids": ids, "values": values}


def _propose(conn, name, arguments):
    _out, change_id = changes.propose(conn, name, _action_input(conn, name, arguments), actor="chat")
    status = "waiting" if change_id else "unchanged"
    return {"status": status, "change_id": change_id, "summary": name,
            "message": "Waiting for the person to approve. Nothing has changed yet."}


def _run_turn(conn, provider, history, tools, *, on_write, call_timeout_s=60, turn_timeout_s=180):
    offered = {t.name for t in tools}
    messages, added, failures = list(history), [], 0

    def end(text, stopped="answered"):
        return TurnDone(text, tuple(added), stopped, Usage(100, 10))

    def add(message):
        messages.append(message)
        added.append(message)

    for _round in range(9):
        reply = None
        try:
            for event in provider.complete(messages, tools, deadline=time.monotonic() + call_timeout_s):
                if isinstance(event, Reply):
                    reply = event
                else:
                    yield event
        except LLMTimeout:
            yield end("", "out_of_time")
            return
        add(Message("assistant", reply.text, reply.tool_calls))
        if not reply.tool_calls:
            yield end(reply.text)
            return
        if _round == 8:
            break
        for call in reply.tool_calls:
            yield ToolStarted(call)
            try:
                if call.name not in offered or not isinstance(call.arguments, dict):
                    raise actions.ActionError("unknown_action", f"There is no tool called {call.name}.")
                if actions.get_action(call.name).effect == "write":
                    result = on_write(call.name, call.arguments)
                else:
                    result = _run_read(conn, call.name, call.arguments)
                error, failures = False, 0
            except actions.ActionError as e:
                result, error, failures = {"error": e.message}, True, failures + 1
            add(Message("tool", json.dumps(result), tool_call_id=call.id, tool_name=call.name))
            yield ToolFinished(call, result, error)
            if failures == 2:
                yield end("", "bad_tool_calls")
                return
    yield end("", "too_many_steps")


def install(monkeypatch) -> None:
    modules = {
        "finance_copilot.chat.tools": {"chat_tools": _chat_tools, "run_read": _run_read,
                                       "action_input": _action_input, "propose": _propose},
        "finance_copilot.chat.prompt": {"system_prompt": lambda conn, today: f"Today is {today}."},
        "finance_copilot.chat.loop": {"run_turn": _run_turn},
    }
    for name, members in modules.items():
        if importlib.util.find_spec(name) is None:
            stand_in = types.ModuleType(name)
            stand_in.__dict__.update(members)
            monkeypatch.setitem(sys.modules, name, stand_in)

