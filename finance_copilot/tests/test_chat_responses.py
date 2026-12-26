"""The adapter for OpenAI's Responses API, against a fake server."""
from __future__ import annotations

import json
import logging
import threading
import time

import pytest
from chat_helpers import FakeServer, delta, sse
from test_chat_measure import dev, stored
from test_chat_routes import (  # noqa: F401
    MARCH,
    ask,
    client,
    model,
    new,
    passed,
    saved,
)

from finance_copilot.api.routes import chat as routes
from finance_copilot.chat import amounts, cancel, fit, measure, providers, suite
from finance_copilot.chat.loop import run_turn
from finance_copilot.chat.providers import common
from finance_copilot.chat.providers import openai as openai_module
from finance_copilot.chat.providers import responses as responses_module
from finance_copilot.chat.providers.openai import OpenAIProvider
from finance_copilot.chat.providers.responses import ResponsesProvider
from finance_copilot.chat.types import Message, Reply, TextDelta, Tool, ToolCall, TurnDone, Usage
from finance_copilot.config import settings
from finance_copilot.pipeline import llm

NOTHING = {"type": "object", "properties": {}, "additionalProperties": False}
TOOLS = [Tool("list_accounts", "Accounts", NOTHING), Tool("get_payment", "One transaction", {
    "type": "object", "properties": {"id": {"type": "string"}}, "required": ["id"], "additionalProperties": False})]
MESSAGES = [Message("system", "You help."), Message("user", "Hi")]
SECRET = "gAAAA-encrypted-reasoning"
THOUGHT = {"type": "reasoning", "id": "rs_1", "summary": [], "encrypted_content": SECRET}


@pytest.fixture
def server(monkeypatch):
    fake = FakeServer()
    monkeypatch.setattr(llm, "_backoff", lambda state: 0.01)
    monkeypatch.setattr(responses_module, "_REFUSED", {})
    monkeypatch.setattr(responses_module, "_NO_EFFORT", set())
    monkeypatch.setattr(llm, "_REFUSED_SETTINGS", {})
    monkeypatch.setattr(settings, "llm_max_attempts", 3)
    monkeypatch.setattr(settings, "llm_provider", "openai")
    monkeypatch.setattr(settings, "llm_base_url", fake.url + "/v1")
    monkeypatch.setattr(settings, "llm_api_key", "k")
    monkeypatch.setattr(settings, "llm_model", "m")
    monkeypatch.setattr(settings, "llm_reasoning_effort", "")
    yield fake
    fake.close()


# --- what the server says ----------------------------------------------------------------


def events(*found) -> list[str]:
    lines = []
    for event in found:
        lines += [f"event: {event['type']}", f"data: {json.dumps(event)}", ""]
    return lines


def text_delta(text, index=0, kind="response.output_text.delta") -> dict:
    return {"type": kind, "output_index": index, "content_index": 0, "delta": text}


def function_call(call_id="c1", name="get_payment", arguments='{"id":"t1"}') -> dict:
    return {"type": "function_call", "id": f"fc_{call_id}", "call_id": call_id, "name": name,
            "arguments": arguments, "status": "completed"}


def item(found: dict, index: int) -> list[dict]:
    """The events of one output item, its arguments in two pieces."""
    if found["type"] != "function_call":
        return [{"type": "response.output_item.done", "output_index": index, "item": found}]
    text, half = found["arguments"], len(found["arguments"]) // 2
    return [
        {"type": "response.output_item.added", "output_index": index, "item": {**found, "arguments": ""}},
        *({"type": "response.function_call_arguments.delta", "output_index": index, "delta": piece}
          for piece in (text[:half], text[half:])),
        {"type": "response.output_item.done", "output_index": index, "item": found},
    ]


def end(kind="completed", usage=None, **more) -> dict:
    return {"type": f"response.{kind}", "response": {"status": kind, "usage": usage, **more}}


def answer(text="ok", **usage) -> dict:
    return {"lines": events({"type": "response.created", "response": {}}, text_delta(text),
                            end(usage=usage or None))}


def calling(*found: dict) -> dict:
    lines = [e for index, one in enumerate(found) for e in item(one, index)]
    return {"lines": events(*lines, end())}


def give(provider, messages=MESSAGES, tools=TOOLS, seconds=5.0):
    events_ = list(provider.complete(messages, tools, deadline=time.monotonic() + seconds))
    assert isinstance(events_[-1], Reply) and all(isinstance(e, TextDelta) for e in events_[:-1])
    return events_[-1], "".join(e.text for e in events_[:-1])


def bodies(server) -> list[dict]:
    return [b for _, b, _ in server.requests]


# --- the request --------------------------------------------------------------------------


def test_what_is_asked(server):
    server.responses.append(answer())
    give(ResponsesProvider())
    path, body, headers = server.requests[0]
    assert path == "/v1/responses" and headers["Authorization"] == "Bearer k"
    assert body == {
        "model": "m", "stream": True, "store": False, "reasoning": {"effort": "low"},
        "input": [{"role": "system", "content": "You help."}, {"role": "user", "content": "Hi"}],
        "tools": [{"type": "function", "name": t.name, "description": t.description, "parameters": t.schema,
                   "strict": False} for t in TOOLS],
    }


def test_without_tools_none_are_named(server):
    server.responses.append(answer())
    give(ResponsesProvider(), tools=[])
    assert "tools" not in bodies(server)[0] and "tool_choice" not in bodies(server)[0]
    assert bodies(server)[0]["store"] is False


@pytest.mark.parametrize("effort, sent", [
    ("", {"reasoning": {"effort": "low"}}), ("high", {"reasoning": {"effort": "high"}}),
    ("none", {"reasoning": {"effort": "none"}, "temperature": 0}),
])
def test_the_effort_asked_for(server, monkeypatch, effort, sent):
    """Light reasoning where the person set nothing; what they set wins."""
    monkeypatch.setattr(settings, "llm_reasoning_effort", effort)
    server.responses.append(answer())
    provider = ResponsesProvider()
    give(provider)
    assert {k: v for k, v in bodies(server)[0].items() if k in ("reasoning", "temperature", "seed")} == sent
    assert provider.efforts_sent == [effort or "low"]


def refusing(param, code, message="no") -> dict:
    return {"status": 400, "body": {"error": {"code": code, "param": param, "message": message}}}


@pytest.mark.parametrize("refusal", [
    refusing("reasoning.effort", "unsupported_parameter"), refusing("reasoning.effort", None),
    refusing(None, None, "Unsupported parameter: 'reasoning.effort' is not supported with this model."),
])
def test_a_model_that_takes_no_effort_is_asked_as_chat_completions_asks_it(server, refusal):
    server.responses += [refusal, answer(), answer()]
    provider = ResponsesProvider()
    said = [*MESSAGES, Message("assistant", "Yes."), Message("user", "Sure?")]
    assert give(provider, said)[0].text == "ok"
    give(ResponsesProvider(), said)  # learned for the model, not for the question
    first, second, third = bodies(server)
    assert first["reasoning"] == {"effort": "low"} and "temperature" not in first
    for body in (second, third):
        assert "reasoning" not in body and body["temperature"] == 0 and body["store"] is False
        assert body["input"][2] == {"role": "assistant", "content": "Yes."}  # nor a phase, newer than it
    assert provider.efforts_sent == [None]
    assert llm._REFUSED_SETTINGS == {}
    assert "reasoning_effort" not in llm._build_provider_request([{"role": "user", "content": "x"}], ["Food"])[2]


def test_a_refused_value_is_not_a_model_that_takes_none(server, monkeypatch):
    monkeypatch.setattr(settings, "llm_reasoning_effort", "minimal")
    server.responses += [refusing("reasoning.effort", "unsupported_value"), answer(), answer()]
    give(ResponsesProvider())
    assert "reasoning" not in bodies(server)[1] and "temperature" not in bodies(server)[1]
    monkeypatch.setattr(settings, "llm_reasoning_effort", "")  # another choice is tried again
    give(ResponsesProvider())
    assert bodies(server)[2]["reasoning"] == {"effort": "low"}


@pytest.mark.parametrize("code", ["unsupported_parameter", None])
def test_a_refused_temperature_is_left_out(server, monkeypatch, code):
    monkeypatch.setattr(settings, "llm_reasoning_effort", "none")
    server.responses += [refusing("temperature", code), answer(), answer()]
    give(ResponsesProvider())
    give(ResponsesProvider())
    assert ["temperature" in b for b in bodies(server)] == [True, False, False]
    assert all(b["reasoning"] == {"effort": "none"} for b in bodies(server))


PHASE = refusing("input[2].phase", "unknown_parameter", "Unknown parameter: 'input[2].phase'.")


@pytest.mark.parametrize("refusal", [PHASE, refusing(None, None, "Unknown parameter: 'input[2].phase'.")])
def test_a_model_that_refuses_phase_is_sent_none(server, refusal):
    said = [*MESSAGES, Message("assistant", "Yes."), Message("user", "Sure?")]
    server.responses += [refusal, answer(), answer()]
    assert give(ResponsesProvider(), said)[0].text == "ok"
    give(ResponsesProvider(), said)
    first, second, third = bodies(server)
    assert first["input"][2]["phase"] == "final_answer"
    for body in (second, third):
        assert body["input"][2] == {"role": "assistant", "content": "Yes."}
        assert body["reasoning"] == {"effort": "low"} and "temperature" not in body


def test_phase_is_left_off_replayed_messages_too(server):
    preamble = {"type": "message", "id": "msg_1", "role": "assistant", "phase": "commentary", "content": []}
    server.responses += [calling(preamble, function_call()), PHASE, answer(), answer()]
    provider = ResponsesProvider()
    list(run_turn(provider, MESSAGES, TOOLS, run=lambda name, args: {}))
    sent = bodies(server)[2]["input"]
    assert [i.get("phase") for i in sent] == [None] * len(sent) and sent[2]["id"] == "msg_1"


def test_a_refusal_of_phase_with_none_sent_is_not_retried(server):
    server.responses.append(PHASE)
    with pytest.raises(llm.LLMRequestRejected):
        give(ResponsesProvider())
    assert len(server.requests) == 1


class Busy(str):
    """A refused setting that lets another thread's refusal arrive while the rest are read."""

    others: set | None = None

    def __hash__(self):
        if self.others is not None:
            self.others.add(f"another {len(self.others)}")
        return str.__hash__(self)


def test_a_refusal_learned_by_another_thread_meanwhile_ends_nothing(server):
    """The check asks four questions at once, and they share what was refused."""
    first = Busy("temperature")
    refused = {first}
    first.others = refused
    responses_module._REFUSED[f"{server.url}/v1/responses", "m", ""] = refused
    server.responses.append(answer())
    assert give(ResponsesProvider())[0].text == "ok"


def test_a_mistyped_effort_is_dropped_for_the_request_and_not_remembered(server, monkeypatch, caplog):
    caplog.set_level(logging.INFO, logger="finance_copilot")
    monkeypatch.setattr(settings, "llm_reasoning_effort", "lwo")
    refusal = refusing("reasoning.effort", "invalid_value", "Invalid value: 'lwo'.")
    server.responses += [refusal, answer(), refusal, answer()]
    said = [*MESSAGES, Message("assistant", "Yes."), Message("user", "Sure?")]
    give(ResponsesProvider(), said)
    give(ResponsesProvider(), said)
    for asked, again in zip(bodies(server)[::2], bodies(server)[1::2], strict=True):
        assert asked["reasoning"] == {"effort": "lwo"}
        assert "reasoning" not in again and "temperature" not in again
        assert again["input"][2]["phase"] == "final_answer"  # not a model that takes no effort
    assert "reasoning effort" in caplog.text and "lwo" not in caplog.text


def test_another_refusal_is_not_retried(server):
    server.responses.append(refusing("input", None, "a reasoning item is missing"))
    with pytest.raises(llm.LLMRequestRejected):
        give(ResponsesProvider())
    assert len(server.requests) == 1


@pytest.mark.parametrize("allowed, choice", [
    ((True, True), None),
    ((False, False), "none"),
    ((False, True), {"type": "allowed_tools", "mode": "auto",
                     "tools": [{"type": "function", "name": "get_payment"}]}),
])
def test_which_tools_may_be_called_leaves_the_list_as_it_is(server, allowed, choice):
    tools = [Tool(t.name, t.description, t.schema, allowed=a) for t, a in zip(TOOLS, allowed, strict=True)]
    server.responses += [answer(), answer()]
    give(ResponsesProvider())
    give(ResponsesProvider(), tools=tools)
    every, some = bodies(server)
    assert some["tools"] == every["tools"] and some.get("tool_choice") == choice


# --- text, calls and usage ------------------------------------------------------------------


def test_text_and_usage(server):
    server.responses.append({"lines": events(
        text_delta("Hel"), text_delta("lo"),
        end(usage={"input_tokens": 90, "output_tokens": 30, "input_tokens_details": {"cached_tokens": 64},
                   "output_tokens_details": {"reasoning_tokens": 20}}))})
    reply, streamed = give(ResponsesProvider())
    assert reply.text == streamed == "Hello" and reply.tool_calls == ()
    assert reply.usage == Usage(90, 30, 64, 20)


@pytest.mark.parametrize("usage, read", [
    (None, Usage()), ([1], Usage()), ({"input_tokens": "9", "output_tokens": -1}, Usage()),
    ({"input_tokens": 9, "output_tokens": 1, "input_tokens_details": [1], "output_tokens_details": None},
     Usage(9, 1)),
    ({"input_tokens": 9, "output_tokens": 1, "input_tokens_details": {"cached_tokens": 10}}, Usage(9, 1)),
])
def test_odd_usage_is_unknown(server, usage, read):
    server.responses.append({"lines": events(text_delta("ok"), end(usage=usage))})
    assert give(ResponsesProvider())[0].usage == read


def message(index: int, phase: str | None, text: str = "") -> dict:
    found = {"type": "message", "id": f"msg_{index}", "role": "assistant",
             "content": [{"type": "output_text", "text": text}] if text else []}
    return {"type": "response.output_item.added", "output_index": index,
            "item": found | ({"phase": phase} if phase else {})}


@pytest.mark.parametrize("last, text", [
    (end(), "Done."),
    (end("incomplete", incomplete_details={"reason": "max_output_tokens"}), "Done." + common.CUT_OFF),
])
def test_without_a_call_the_final_answer_is_the_answer(server, last, text):
    server.responses.append({"lines": events(
        message(0, "commentary"), text_delta("Looking."), message(1, "final_answer"), text_delta("Done.", index=1),
        last)})
    reply, streamed = give(ResponsesProvider())
    assert reply.text == streamed == text


@pytest.mark.parametrize("phases, second, text", [
    ((None, None), "Done.", "Looking.\n\nDone."),
    (("commentary", None), "Done.", "Done."),
    (("commentary", "final_answer"), "", "Looking."),  # all that was said, once it is whole
    ((None, "final_answer"), "Done.", "Looking.\n\nDone."),  # only what is marked commentary goes
    (("final_answer", None), "Done.", "Looking.\n\nDone."),
    (("final_answer", "commentary"), "Done.", "Looking."),
])
def test_an_answer_is_never_only_shortened_to_nothing(server, phases, second, text):
    server.responses.append({"lines": events(
        message(0, phases[0]), text_delta("Looking."), message(1, phases[1]),
        *([text_delta(second, index=1)] if second else []), end())})
    reply, streamed = give(ResponsesProvider())
    assert reply.text == streamed == text


def test_words_before_a_call_are_kept_with_it_and_not_shown(server):
    server.responses.append({"lines": events(
        message(0, "commentary"), text_delta("Looking."), *item(function_call(), 1), end())})
    reply, streamed = give(ResponsesProvider())
    assert streamed == "" and reply.text == "Looking." and len(reply.tool_calls) == 1


PREAMBLE = [message(0, "commentary"), text_delta("Let me look into that.")]


@pytest.mark.parametrize("response, ends", [
    ({"lines": events(*PREAMBLE, *[text_delta("a")] * 20), "gap": 0.1}, llm.LLMTimeout),
    ({"lines": events(*PREAMBLE)}, llm.LLMUnavailableError),  # the connection ends
    ({"lines": events(*PREAMBLE, end("incomplete", incomplete_details={"reason": "max_output_tokens"}))},
     llm.LLMRequestRejected),
])
def test_a_preamble_is_never_what_an_unfinished_answer_holds(server, response, ends):
    server.responses.append(response)
    seen = []
    with pytest.raises(ends):
        for event in ResponsesProvider().complete(MESSAGES, TOOLS, deadline=time.monotonic() + 1.5):
            seen.append(event)
    assert seen == []


def test_a_turn_out_of_time_keeps_no_preamble(server):
    server.responses.append({"lines": events(*PREAMBLE, *[text_delta("a")] * 20), "gap": 0.1})
    found = list(run_turn(ResponsesProvider(), MESSAGES, TOOLS, run=lambda name, args: {}, call_timeout_s=1.5))
    assert found == [TurnDone("", (), "out_of_time", Usage())]


def test_a_stopped_turn_keeps_no_preamble(model, client, monkeypatch):  # noqa: F811
    passed()
    monkeypatch.setattr(routes, "current_provider", ResponsesProvider)
    conversation = new(client)
    model.responses.append({"lines": events(*PREAMBLE, *[text_delta(".")] * 200), "gap": 0.05})
    stop = threading.Timer(1.0, lambda: client.post(f"/api/chat/conversations/{conversation}/stop"))
    stop.start()
    found = ask(client, conversation)
    stop.join()
    assert [name for name, _ in found if name == "text"] == []
    rows = saved("SELECT text, turn_json, stopped FROM chat_messages WHERE role = 'assistant'")
    assert [(text, stopped is not None) for text, _, stopped in rows] == [("", True)]
    assert "look into" not in json.dumps(rows)


def test_a_refusal_is_the_answer(server):
    server.responses.append({"lines": events(
        text_delta("I can't ", kind="response.refusal.delta"), text_delta("do that.", kind="response.refusal.delta"),
        end())})
    reply, streamed = give(ResponsesProvider())
    assert reply.text == streamed == "I can't do that."


def test_several_calls_at_once(server):
    server.responses.append(calling(THOUGHT, function_call("a"), function_call("b", "list_accounts", "oops")))
    reply, streamed = give(ResponsesProvider())
    assert streamed == "" and reply.tool_calls == (
        ToolCall("a", "get_payment", {"id": "t1"}), ToolCall("b", "list_accounts", "oops"))


# --- what goes back ---------------------------------------------------------------------


def test_a_turn_carries_the_reasoning_between_its_calls(server, caplog):
    caplog.set_level(logging.DEBUG, logger="finance_copilot")
    preamble = {"type": "message", "id": "msg_1", "role": "assistant", "status": "completed",
                "phase": "commentary", "content": [{"type": "output_text", "text": "Looking."}]}
    first, second = function_call("c1"), function_call("c2", "list_accounts", "{}")
    server.responses += [
        {"lines": events(*item(THOUGHT, 0), text_delta("Looking.", 1), *item(preamble, 1), *item(first, 2), end())},
        calling(THOUGHT | {"id": "rs_2"}, second),
        answer("Done."),
    ]
    found = list(run_turn(ResponsesProvider(), MESSAGES, TOOLS, run=lambda name, args: {"n": 1}))
    assert isinstance(found[-1], TurnDone) and found[-1].text == "Done."
    one, two, three = (b["input"] for b in bodies(server))
    output = {"type": "function_call_output", "call_id": "c1", "output": '{"n":1}'}
    assert two == [*one, THOUGHT, preamble, first, output]
    assert three == [*two, THOUGHT | {"id": "rs_2"}, second, output | {"call_id": "c2"}]
    assert all(b["store"] is False and b["tools"] == bodies(server)[0]["tools"] for b in bodies(server))
    assert SECRET not in caplog.text and SECRET not in repr(found)


def test_a_history_it_did_not_write_is_put_in_its_own_shape(server):
    messages = [
        *MESSAGES, Message("assistant", "Let me see.", (ToolCall("c1", "get_payment", {"id": "t1"}),
                                                       ToolCall("c2", "get_payment", '{"id":'))),
        Message("tool", '{"a":1}', tool_call_id="c1", tool_name="get_payment"),
        Message("tool", '{"error":"x"}', tool_call_id="c2", tool_name="get_payment"),
        Message("assistant", "It is 1."), Message("user", "Again?"),
    ]
    server.responses.append(answer())
    give(ResponsesProvider(), messages)
    assert bodies(server)[0]["input"][2:] == [
        {"role": "assistant", "content": "Let me see.", "phase": "commentary"},
        {"type": "function_call", "call_id": "c1", "name": "get_payment", "arguments": '{"id":"t1"}'},
        {"type": "function_call", "call_id": "c2", "name": "get_payment", "arguments": '{"id":'},
        {"type": "function_call_output", "call_id": "c1", "output": '{"a":1}'},
        {"type": "function_call_output", "call_id": "c2", "output": '{"error":"x"}'},
        {"role": "assistant", "content": "It is 1.", "phase": "final_answer"},
        {"role": "user", "content": "Again?"},
    ]


def test_reasoning_that_cannot_be_sent_back_is_left_out(server):
    bare = {"type": "reasoning", "id": "rs_1", "summary": []}
    server.responses += [calling(bare, function_call()), answer()]
    list(run_turn(ResponsesProvider(), MESSAGES, TOOLS, run=lambda name, args: {}))
    assert [i.get("type", i.get("role")) for i in bodies(server)[1]["input"]] == [
        "system", "user", "function_call", "function_call_output"]
    assert "id" not in bodies(server)[1]["input"][2]


@pytest.mark.parametrize("wrote, held", [
    ('{"id": "t1"}', {"id": "t1"}), ('{"id": 1}', {"id": True}), ('{"id": 1}', {"id": 2}), ('{"id":', {"id": "t1"}),
])
def test_a_call_changed_above_the_adapter_goes_back_as_the_history_holds_it(server, wrote, held):
    server.responses += [calling(THOUGHT, function_call(arguments=wrote)), answer()]
    provider = ResponsesProvider()
    reply, _ = give(provider)
    changed = ToolCall("c1", "list_accounts", held)
    give(provider, [*MESSAGES, Message("assistant", reply.text, (changed,)),
                    Message("tool", "{}", tool_call_id="c1", tool_name="list_accounts")])
    thought, call = bodies(server)[1]["input"][2:4]
    assert thought == THOUGHT and call["name"] == "list_accounts" and call["id"] == "fc_c1"
    assert json.dumps(json.loads(call["arguments"])) == json.dumps(held)


@pytest.mark.parametrize("wrote", ['{"id":  "t1"}', '{"id":', ""])
def test_a_call_nothing_changed_goes_back_as_it_came(server, wrote):
    server.responses += [calling(THOUGHT, function_call(arguments=wrote)), answer()]
    list(run_turn(ResponsesProvider(), MESSAGES, TOOLS, run=lambda name, args: {}))
    assert bodies(server)[1]["input"][2:4] == [THOUGHT, function_call(arguments=wrote)]


def test_the_checks_spoiled_call_is_the_one_sent_back(server):
    """Case 6 changes the model's period after the adapter has returned the call."""
    case = next(c for c in suite.CASES if c.number == 6)
    wrote = function_call("c1", "summarise_payments",
                          json.dumps({"filter": {"period": {"month": "2026-02"}}, "group_by": "none"}))
    server.responses += [calling(THOUGHT, wrote), answer("Done.")] * len(case.wordings)
    result = suite.run_suite(ResponsesProvider(), cases=[6])
    assert [run.calls[0].injected for run in result.runs] == [True] * len(case.wordings)
    for body, run in zip(bodies(server)[1::2], result.runs, strict=True):
        call, output = body["input"][-2:]
        assert json.loads(call["arguments"]) == run.calls[0].arguments
        assert json.loads(call["arguments"])["filter"]["period"] == {"month": "last month"}
        assert "error" in json.loads(output["output"]) and THOUGHT in body["input"]


def test_arguments_of_null_are_no_arguments(server):
    broken = function_call() | {"arguments": None}
    server.responses.append({"lines": events(
        {"type": "response.output_item.added", "output_index": 0, "item": broken},
        {"type": "response.function_call_arguments.delta", "output_index": 0, "delta": ""},
        {"type": "response.output_item.done", "output_index": 0, "item": broken}, end())})
    assert give(ResponsesProvider())[0].tool_calls == (ToolCall("c1", "get_payment", {}),)


@pytest.mark.parametrize("url", ["https://xn--pi-8ka.openai.com/v1", "https://\u0100\u0300.example/v1"])
def test_an_address_that_cannot_be_read_is_nobodys(url):
    assert common.is_openai(url) is False and common.is_loopback(url) is False


def test_hidden_amounts_stay_hidden(server):
    """The model is sent names, what it wrote goes back as it wrote it, and the person reads figures."""
    wrote = function_call("c1", arguments='{"id":"t1"}')
    server.responses += [calling(THOUGHT, wrote), answer("You spent AMOUNT_1.")]
    provider = amounts.Hidden(fit.Fitted(ResponsesProvider()), amounts.Names())
    found = list(run_turn(provider, MESSAGES, TOOLS, run=lambda name, args: {"spent": 8404}))
    assert found[-1].text == "You spent \u20b98,404."
    assert "8404" not in json.dumps(bodies(server)) and THOUGHT in bodies(server)[1]["input"]


def test_the_developer_view_shows_what_is_on_the_wire_and_not_the_reasoning(server):
    server.responses += [calling(THOUGHT, function_call()), answer("Done.")]
    trace = measure.Trace(hidden=False)
    provider = measure.Measured(ResponsesProvider(), trace)
    for event in run_turn(provider, MESSAGES, TOOLS, run=lambda name, args: {"n": 1}):
        trace.saw(event)
    kept = trace.dump()
    assert SECRET not in kept and "rs_1" not in kept
    assert json.loads(kept)["sent"]["messages"] == [
        {"role": "system", "content": "You help."}, {"role": "user", "content": "Hi"},
        {"role": "assistant", "content": "(encrypted reasoning, not kept)"},
        {"role": "assistant", "content": "", "calls": [{"name": "get_payment", "arguments": '{"id":"t1"}'}]},
        {"role": "tool", "content": '{"n":1}', "tool": "get_payment"},
    ]


def test_nothing_of_the_reasoning_reaches_the_ledger(model, client, monkeypatch):  # noqa: F811
    passed()
    monkeypatch.setattr(routes, "current_provider", ResponsesProvider)
    dev(client)
    conversation = new(client)
    searched = function_call("c1", "search_payments", json.dumps(MARCH))
    model.responses += [calling(THOUGHT, searched), answer("Done.")]
    name, data = ask(client, conversation)[-1]
    assert name == "done" and data["message"]["text"] == "Done."
    assert [path for path, _, _ in model.requests] == ["/v1/responses"] * 2
    assert THOUGHT in model.requests[1][1]["input"] and all(b["store"] is False for _, b, _ in model.requests)
    everything = json.dumps([stored(), saved("SELECT * FROM chat_messages"), saved("SELECT * FROM chat_conversations")])
    assert "encrypted reasoning" in everything and SECRET not in everything and SECRET not in json.dumps(data)


# --- how it goes wrong -------------------------------------------------------------------


@pytest.mark.parametrize("error", [
    {"type": "error", "code": "server_error", "message": "Bearer sk-SECRETKEY broke", "param": None},
    {"type": "response.failed", "response": {"error": {"code": "x", "message": "Bearer sk-SECRETKEY broke"}}},
    {"error": {"message": "Bearer sk-SECRETKEY broke"}, "type": "error"},
])
def test_an_error_in_the_stream(server, monkeypatch, error):
    monkeypatch.setattr(settings, "llm_api_key", "sk-SECRETKEY")
    server.responses.append({"lines": [f"data: {json.dumps(error)}", ""]})
    with pytest.raises(llm.LLMRequestRejected, match="broke") as raised:
        give(ResponsesProvider())
    assert "SECR" not in str(raised.value)


def test_a_failure_that_says_nothing(server):
    server.responses.append({"lines": events({"type": "response.failed", "response": {"error": None}})})
    with pytest.raises(llm.LLMRequestRejected):
        give(ResponsesProvider())


@pytest.mark.parametrize("response, error, match", [
    ({"status": 401, "body": {"error": {"message": "bad key"}}}, llm.LLMUnavailableError, "bad key"),
    ({"status": 400, "body": {"error": {"message": "too long"}}}, llm.LLMRequestRejected, "too long"),
    ({"lines": ["data: not json"]}, llm.LLMUnavailableError, "not a chat reply"),
])
def test_a_refused_request(server, response, error, match):
    server.responses.append(response)
    with pytest.raises(error, match=match):
        give(ResponsesProvider())
    assert len(server.requests) == 1


def test_a_busy_provider_is_retried_before_the_first_piece(server):
    server.responses += [{"status": 503}, {"lines": [], "cut": True}, answer()]
    assert give(ResponsesProvider())[0].text == "ok" and len(server.requests) == 3


@pytest.mark.parametrize("cut", [True, False])
def test_a_stream_that_ends_early_is_not_an_answer(server, cut):
    server.responses.append({"lines": events(text_delta("Hel")), "cut": cut})
    seen = []
    with pytest.raises(llm.LLMUnavailableError, match="cut off"):
        for event in ResponsesProvider().complete(MESSAGES, TOOLS, deadline=time.monotonic() + 5):
            seen.append(event)
    assert seen == [TextDelta("Hel")] and len(server.requests) == 1


def incomplete(*before, reason="max_output_tokens") -> dict:
    return {"lines": events(*before, end("incomplete", incomplete_details={"reason": reason}))}


def test_a_cut_answer_is_marked(server):
    server.responses.append(incomplete(text_delta("Hel")))
    reply, streamed = give(ResponsesProvider())
    assert reply.text == streamed == "Hel" + common.CUT_OFF


@pytest.mark.parametrize("arguments", ["", '{"id":'])
def test_a_cut_call_goes_back_to_the_model_and_its_reasoning_does_not(server, arguments):
    added = {"type": "response.output_item.added", "output_index": 1,
             "item": function_call(arguments="") | {"status": "in_progress"}}
    piece = {"type": "response.function_call_arguments.delta", "output_index": 1, "delta": arguments}
    server.responses += [incomplete(*item(THOUGHT, 0), added, piece), answer()]
    found = list(run_turn(ResponsesProvider(), MESSAGES, TOOLS, run=lambda name, args: pytest.fail("not run")))
    assert found[-1].text == "ok"
    assert bodies(server)[1]["input"][2] == {
        "type": "function_call", "call_id": "c1", "name": "get_payment", "arguments": arguments}


@pytest.mark.parametrize("reason", ["max_output_tokens", "content_filter"])
def test_nothing_before_the_cut_is_not_asked_for_twice(server, reason):
    server.responses.append(incomplete(reason=reason))
    with pytest.raises(llm.LLMRequestRejected, match=reason):
        give(ResponsesProvider())


@pytest.mark.parametrize("response", [
    {"delay": 1.0, "lines": []},
    {"lines": events(text_delta("a"), text_delta("b")), "gap": 1.0},
    {"lines": events(*[text_delta("a")] * 50), "gap": 0.05},
])
def test_a_slow_answer_stays_inside_the_deadline(server, response):
    server.responses.append(response)
    start = time.monotonic()
    with pytest.raises(llm.LLMTimeout):
        give(ResponsesProvider(), seconds=0.3)
    assert time.monotonic() - start < 0.8


def test_a_stopped_request(server):
    server.responses.append({"lines": events(*[text_delta("a")] * 100), "gap": 0.05})
    stop = cancel.Cancel()
    threading.Timer(0.2, stop.set).start()
    start = time.monotonic()
    with cancel.scope(stop), pytest.raises(llm.LLMUnavailableError):
        give(ResponsesProvider(), seconds=30)
    assert time.monotonic() - start < 2 and server.broken.wait(3)


def test_closing_closes_the_connection(server):
    server.responses.append({"lines": events(*[text_delta("a" * 20000)] * 200), "gap": 0.01})
    stream = ResponsesProvider().complete(MESSAGES, TOOLS, deadline=time.monotonic() + 30)
    next(stream)
    stream.close()
    assert server.broken.wait(3)


def test_it_never_sends_a_key_over_cleartext(server, monkeypatch):
    monkeypatch.setattr(settings, "llm_base_url", "http://example.com/v1")
    with pytest.raises(llm.LLMUnavailableError, match="cleartext"):
        give(ResponsesProvider())


# --- when it is used --------------------------------------------------------------------


@pytest.mark.parametrize("url, openai", [
    ("https://api.openai.com/v1", True), ("https://API.openai.com:443/v1/", True),
    ("https://eu.api.openai.com/v1", True),
    ("http://api.openai.com/v1", False), ("https://api.openai.com:8443/v1", False),
    ("https://api.openai.com.example.com/v1", False), ("https://evilapi.openai.com.example/v1", False),
    ("https://evilapi.openai.com/v1", False), ("https://api.openai.com@example.com/v1", False),
    ("https://openrouter.ai/api/v1", False), ("http://localhost:11434/v1", False), ("", False), ("https://[", False),
])
def test_only_openais_own_host_is_asked_over_it(monkeypatch, url, openai):
    monkeypatch.setattr(settings, "llm_provider", "openai")
    monkeypatch.setattr(settings, "llm_base_url", url)
    assert common.is_openai(url) is openai
    assert type(providers.current_provider()) is (ResponsesProvider if openai else OpenAIProvider)
    assert type(providers.openai_provider(responses=False)) is OpenAIProvider  # for the check's script


def test_chat_completions_says_what_effort_it_sent(server, monkeypatch):
    monkeypatch.setattr(settings, "llm_reasoning_effort", "low")
    refused = {"status": 400, "body": {"error": {"param": "reasoning_effort", "message": "not with tools"}}}
    server.responses += [refused, {"lines": sse(delta("ok", finish="stop"))}]
    monkeypatch.setattr(openai_module, "_WITH_TOOLS", {})
    provider = OpenAIProvider()
    give(provider)
    assert provider.efforts_sent == ["none"]
