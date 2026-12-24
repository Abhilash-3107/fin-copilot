"""What an answer used, kept and shown only in developer mode (chat/measure.py)."""
from __future__ import annotations

import json
import logging
import re
import time

import pytest
from chat_helpers import ScriptedProvider, asks, call, delta, sse
from test_chat_changes import decide, moves, payments, the_change, told
from test_chat_routes import (  # noqa: F401
    MARCH,
    answer,
    ask,
    client,
    model,
    new,
    passed,
    saved,
    tool_call,
)

from finance_copilot.api.routes import chat as routes
from finance_copilot.chat import cancel, measure, turn
from finance_copilot.chat.types import Message, Reply, TextDelta, Tool, Usage
from finance_copilot.config import settings
from finance_copilot.pipeline.llm import LLMTimeout, LLMUnavailableError

KEY = "sk-test-SECRETSECRET1234"


def dev(client, on: bool = True) -> None:  # noqa: F811
    assert client.put("/api/config", json={"dev_mode": on}).status_code == 200


def usage(prompt=900, completion=40, cached=None, reasoning=None) -> dict:
    found: dict = {"prompt_tokens": prompt, "completion_tokens": completion}
    if cached is not None:
        found["prompt_tokens_details"] = {"cached_tokens": cached}
    if reasoning is not None:
        found["completion_tokens_details"] = {"reasoning_tokens": reasoning}
    return {"choices": [], "usage": found}


def searches(**used) -> dict:
    wire = tool_call("search_payments", MARCH)
    return {"lines": [*wire["lines"][:-2], f"data: {json.dumps(usage(**used))}", "", "data: [DONE]", ""]}


def replies(text, **used) -> dict:
    return {"lines": sse(delta(text), delta(finish="stop"), usage(**used))}


def stored() -> list:
    return [r[0] for r in saved("SELECT trace_json FROM chat_messages WHERE role = 'assistant' ORDER BY rowid")]


def of(client, conversation) -> dict:  # noqa: F811
    return client.get(f"/api/chat/conversations/{conversation}").json()["messages"][-1]


@pytest.fixture
def scripted(client, monkeypatch):  # noqa: F811
    passed()
    provider = ScriptedProvider()
    monkeypatch.setattr(routes, "current_provider", lambda: provider)
    return provider


# --- what is sent is what it was -----------------------------------------------------------


def _requests(model, client, on: bool) -> list[str]:  # noqa: F811
    dev(client, on)
    model.requests.clear()
    conversation = new(client)
    model.responses += [searches(cached=10), replies("You spent AMOUNT_1.")]
    ask(client, conversation)
    model.responses += [answer("Yes.")]
    ask(client, conversation, "Sure? I typed 8404 myself.")
    sent = [json.dumps([path, body, headers.get("Authorization")]) for path, body, headers in model.requests]
    # Each result carries a reference made anew each time, with developer mode or without.
    return [re.sub(r"r_[0-9A-Z]{26}", "r_", one) for one in sent]


def test_developer_mode_does_not_change_one_character_of_what_is_sent(model, client):  # noqa: F811
    passed()
    off, on = _requests(model, client, False), _requests(model, client, True)
    assert len(off) == 3 and off == on


def test_nor_to_a_hosted_model(model, client, monkeypatch):  # noqa: F811
    monkeypatch.setattr(settings, "llm_model", "m-cloud")
    passed()
    assert client.put("/api/chat/settings", json={"agree": True}).status_code == 200
    off, on = _requests(model, client, False), _requests(model, client, True)
    assert len(off) == 3 and off == on and "AMOUNT_1" in off[1]


# --- what is kept ----------------------------------------------------------------------------


def test_with_developer_mode_off_nothing_is_kept_or_sent(model, client):  # noqa: F811
    passed()
    conversation = new(client)
    model.responses += [searches(cached=10), replies("Done.")]
    done = ask(client, conversation)[-1][1]
    assert "trace" not in done and "trace" not in done["message"] and stored() == [None]
    assert "trace" not in of(client, conversation)


def test_an_answer_keeps_each_call_each_tool_and_what_was_sent(model, client):  # noqa: F811
    passed()
    dev(client)
    conversation = new(client)
    model.responses += [searches(prompt=4000, completion=30, cached=1024, reasoning=12),
                        replies("You spent a lot.", prompt=5000, completion=20, cached=4000)]
    message = ask(client, conversation)[-1][1]["message"]
    trace = message["trace"]
    assert (trace["window"], trace["hidden"]) == (None, False)
    first, tool, last = trace["steps"]
    assert (first["kind"], first["ended"]) == ("model", "tools")
    assert (first["input"], first["cached"], first["output"], first["reasoning"]) == (4000, 1024, 30, 12)
    assert (last["ended"], last["cached"], last["reasoning"]) == ("answered", 4000, None)
    assert 0 <= first["first_s"] <= first["seconds"]
    assert sum(first["parts"].values()) == 4000 and sum(last["parts"].values()) == 5000
    assert first["parts"]["results"] == 0 == first["parts"]["earlier"] and last["parts"]["results"] > 0
    assert all(first["parts"][part] > 0 for part in ("instructions", "tools", "question"))
    assert (tool["kind"], tool["name"], tool["arguments"], tool["error"]) == ("tool", "search_payments", MARCH, None)
    assert tool["rows"] > 0 and tool["tokens"] > 0 and tool["seconds"] >= 0
    sent = trace["sent"]
    assert [m["role"] for m in sent["messages"]] == ["system", "user", "assistant", "tool"]
    wire = model.requests[-1][1]["messages"]
    assert [m["content"] for m in sent["messages"]] == [m["content"] for m in wire]
    assert sent["messages"][2]["calls"] == [{"name": "search_payments", "arguments": MARCH}]
    assert sent["messages"][3]["tool"] == "search_payments"
    assert sent["tools"] == [t["function"]["name"] for t in model.requests[-1][1]["tools"]]
    assert of(client, conversation) == message
    assert json.loads(stored()[0]) == trace

    model.responses += [replies("Again.", prompt=6000)]
    again = ask(client, conversation, "And April?")[-1][1]["message"]["trace"]
    (only,) = again["steps"]
    assert only["parts"]["earlier"] > 0 == only["parts"]["results"] and only["cached"] is None

    dev(client, False)
    assert "trace" not in of(client, conversation)
    dev(client)
    assert of(client, conversation)["trace"] == again


def test_what_a_provider_does_not_say_stays_unknown(model, client):  # noqa: F811
    passed()
    dev(client)
    conversation = new(client)
    model.responses.append(answer("Hello."))
    (only,) = ask(client, conversation)[-1][1]["message"]["trace"]["steps"]
    assert (only["input"], only["cached"], only["output"], only["reasoning"]) == (None, None, None, None)
    assert sum(only["parts"].values()) > 0  # estimates all the same


def test_a_failed_answer_keeps_what_was_recorded(model, client):  # noqa: F811
    passed()
    dev(client)
    conversation = new(client)
    model.responses += [searches(), {"lines": sse(delta("You spent"), done=False), "cut": True}]
    name, data = ask(client, conversation)[-1]
    assert name == "error"
    assert [s.get("ended", s["kind"]) for s in data["trace"]["steps"]] == ["tools", "tool", "failed"]
    assert of(client, conversation)["trace"] == data["trace"]


def test_a_timeout_and_a_stop_are_told_apart(model, client, monkeypatch):  # noqa: F811
    passed()
    dev(client)
    real = turn.run_turn
    monkeypatch.setattr(turn, "run_turn", lambda *a, **k: real(*a, **k, call_timeout_s=0.3))
    conversation = new(client)
    model.responses.append({"delay": 2, "lines": sse(delta("late", finish="stop"))})
    (only,) = ask(client, conversation)[-1][1]["message"]["trace"]["steps"]
    assert only["ended"] == "timeout"


def test_an_error_without_developer_mode_has_no_trace(model, client):  # noqa: F811
    passed()
    conversation = new(client)
    model.responses.append({"lines": sse(delta("You"), done=False), "cut": True})
    assert "trace" not in ask(client, conversation)[-1][1] and stored() == [None]


def test_a_hosted_models_trace_holds_what_left_this_computer(model, client, monkeypatch, caplog):  # noqa: F811
    monkeypatch.setattr(settings, "llm_model", "m-cloud")
    monkeypatch.setattr(settings, "llm_api_key", KEY)
    passed()
    assert client.put("/api/chat/settings", json={"agree": True}).status_code == 200
    dev(client)
    conversation = new(client)
    caplog.set_level(logging.DEBUG)
    model.responses += [searches(), replies("You spent AMOUNT_1 on food.")]
    message = ask(client, conversation)[-1][1]["message"]
    trace = message["trace"]
    assert trace["hidden"]
    sent = json.dumps(trace["sent"])
    assert "AMOUNT_1" in sent and "8404" not in sent
    assert [m["content"] for m in trace["sent"]["messages"]] == [
        m["content"] for m in model.requests[-1][1]["messages"]]
    kept = stored()[0]
    for secret in (KEY, "Authorization", "Bearer", model.url, "127.0.0.1", "chat/completions"):
        assert secret not in kept
    # Nothing of the record is logged: not a tool's arguments, a result or a message sent.
    for part in ("Food & Dining", "AMOUNT_1", KEY, "trace"):
        assert part not in caplog.text


def test_the_server_of_a_failing_model_is_not_recorded(model, client, monkeypatch):  # noqa: F811
    monkeypatch.setattr(settings, "llm_api_key", KEY)
    passed()
    dev(client)
    conversation = new(client)
    model.responses.append({"status": 401, "body": {"error": {"message": f"bad key {KEY} at {model.url}?a=1"}}})
    assert ask(client, conversation)[-1][0] == "error"
    assert KEY not in stored()[0] and model.url not in stored()[0]


def test_a_stopped_answer_keeps_what_was_recorded(client, scripted):  # noqa: F811
    dev(client)
    conversation = new(client)

    def stopped(messages, deadline):
        turn.stop(conversation)
        raise LLMUnavailableError("the request was stopped")

    scripted.steps = [asks(call("list_accounts")), stopped]
    message = told(client, conversation, text="Which accounts?")
    assert message["stopped"] == "This answer was stopped before it was finished."
    assert [s.get("ended", s["kind"]) for s in message["trace"]["steps"]] == ["tools", "tool", "stopped"]


def test_both_parts_of_an_approved_change_are_recorded(client, scripted):  # noqa: F811
    dev(client)
    one, two, _ = payments()
    conversation = new(client)
    scripted.steps = [asks(moves(one, two)), Reply("Done.", usage=Usage(50, 5))]
    change = the_change(told(client, conversation, text="Move those"))
    assert decide(client, change).status_code == 200
    second = told(client, conversation, after=change)
    first, after = [json.loads(t) for t in stored()]
    assert [s["kind"] for s in first["steps"]] == ["model", "tool"]
    assert first["steps"][1]["name"] == "set_category"
    assert [s["kind"] for s in after["steps"]] == ["model"] and second["trace"] == after


def test_a_call_that_shows_no_step_and_a_refused_one_are_recorded(client, scripted):  # noqa: F811
    dev(client)
    conversation = new(client)
    scripted.steps = [asks(call("no_such_tool", {"a": 1})), Reply("Sorry.")]
    message = told(client, conversation, text="Do it")
    assert message["steps"] == []
    tool = message["trace"]["steps"][1]
    assert tool["name"] == "no_such_tool" and "There is no tool" in tool["error"] and tool["rows"] is None


def test_developer_mode_is_read_when_the_turn_starts(client, scripted):  # noqa: F811
    conversation = new(client)

    def switched(messages, deadline):
        dev(client)
        return Reply("Hi.")

    scripted.steps = [switched]
    assert "trace" not in told(client, conversation, text="Hello") and stored() == [None]

    def off(messages, deadline):
        dev(client, False)
        return Reply("Hi.")

    scripted.steps = [off]
    message = told(client, conversation, text="Hello again")
    assert "trace" not in message and stored()[-1] is not None


@pytest.mark.parametrize("save", [True, False])
def test_it_goes_with_the_conversation(client, scripted, save):  # noqa: F811
    dev(client)
    assert client.put("/api/chat/settings", json={"save": save}).status_code == 200
    conversation = new(client)
    scripted.steps = [Reply("Hi.")]
    told(client, conversation, text="Hello")
    assert of(client, conversation)["trace"]["steps"]
    assert len(stored()) == (1 if save else 0)
    assert client.delete(f"/api/chat/conversations/{conversation}").status_code == 200
    assert stored() == []


# --- the wrapper -----------------------------------------------------------------------------


class One:
    provider, context_tokens = "ollama", 16000

    def __init__(self, raises=None):
        self.raises = raises

    def complete(self, messages, tools, *, deadline):
        yield TextDelta("a")
        if self.raises:
            raise self.raises
        yield Reply("a", usage=Usage(None, 3))


@pytest.mark.parametrize("raises, ended", [
    (None, "answered"), (LLMTimeout("slow"), "timeout"), (LLMUnavailableError("gone"), "failed")])
def test_how_a_call_ended(raises, ended):
    trace = measure.Trace(hidden=False)
    provider = measure.Measured(One(raises), trace)
    assert provider.context_tokens == 16000
    try:
        list(provider.complete([Message("system", "s"), Message("user", "q")], [Tool("t", "d", {})],
                               deadline=time.monotonic() + 5))
    except (LLMUnavailableError, LLMTimeout):
        pass
    (only,) = trace.data()["steps"]
    assert only["ended"] == ended and only["input"] is None and trace.data()["window"] == 16000


def test_a_call_closed_half_way_was_stopped():
    trace = measure.Trace(hidden=False)
    events_ = measure.Measured(One(), trace).complete([Message("user", "q")], [], deadline=time.monotonic() + 5)
    next(events_)
    events_.close()
    assert trace.data()["steps"][0]["ended"] == "stopped"


def test_a_call_that_fails_because_the_turn_was_stopped_was_stopped():
    trace, stop = measure.Trace(hidden=False), cancel.Cancel()
    stop.set()
    with cancel.scope(stop), pytest.raises(LLMUnavailableError):
        list(measure.Measured(One(LLMUnavailableError("shut")), trace).complete(
            [Message("user", "q")], [], deadline=time.monotonic() + 5))
    assert trace.data()["steps"][0]["ended"] == "stopped"


def test_no_call_means_no_record():
    assert measure.Trace(hidden=False).data() is None
