"""What the review of part C found: trimming, asking again, stopping, and what is told."""
from __future__ import annotations

import json
import types

import pytest
from chat_helpers import asks, call, says
from test_chat_changes import (  # noqa: F401
    around_the_tool,
    decide,
    hosted,
    moves,
    notes,
    payments,
    script,
    send,
    the_change,
    told,
)
from test_chat_routes import client, events, model, new, saved  # noqa: F401
from test_chat_sent import add_category, assert_only_added_to, titles, watched

from finance_copilot.chat import loop, turn
from finance_copilot.db.connection import get_connection
from finance_copilot.pipeline.llm import LLMUnavailableError


def said(request) -> str:
    return "\n".join(m.content for m in request[0])


def mode(client, conversation, to: str) -> None:  # noqa: F811
    assert client.patch(f"/api/chat/conversations/{conversation}", json={"mode": to}).status_code == 200


# --- 1: a cut takes old turns, not what they were told -----------------------------------------


def test_a_small_window_still_holds_the_date_the_categories_and_the_mode(client, script, monkeypatch):  # noqa: F811
    script.context_tokens = 16_384
    requests = watched(script)
    conversation = new(client)
    monkeypatch.setenv("FC_TODAY", "2026-05-05")
    script.steps = [says("word " * 600) for _ in range(30)]
    told(client, conversation, text="Question 0")
    monkeypatch.setenv("FC_TODAY", "2026-06-06")
    add_category("Street Food")
    mode(client, conversation, "answer")
    for n in range(1, 25):
        told(client, conversation, text=f"Question {n}")
    last = requests[-1]
    assert "Question 0" not in said(last), "nothing was cut: the test proves nothing"
    assert "Question 1\n" not in said(last) + "\n", "the turn that was told is still there"
    for wanted in ("Today is now 2026-06-06", "Street Food", "Only answers"):
        assert wanted in said(last), wanted
    # One note, in front of the first question kept, and the same from call to call between cuts.
    assert said(last).count("A note from the app") == 1
    first = [m for m in last[0] if m.role == "user"][0]
    assert first.content.startswith("A note from the app")
    broken = sum(b[0][:len(a[0])] != a[0] for a, b in zip(requests, requests[1:], strict=False))
    assert 0 < broken <= 8, broken


def test_what_became_of_a_change_stays_with_the_question_it_was_told_before():
    from finance_copilot.chat import fit
    from finance_copilot.chat.types import Message, ToolCall

    asked = ToolCall("told1_abc", "get_change", {"change_id": "abc"})
    said_ = [Message("system", "s"), Message("user", "one " * 400), Message("assistant", "two " * 400),
             Message("assistant", "", (asked,)), Message("tool", '{"change_id":"abc","status":"approved"}',
                                                         tool_call_id=asked.id, tool_name=asked.name),
             Message("user", "Did it happen?")]
    provider = types.SimpleNamespace(provider="openai", context_tokens=fit.ANSWER_ROOM + 500)
    sent = fit.fit(said_, [], provider)
    assert [m.role for m in sent] == ["system", "assistant", "tool", "user"]
    assert '"approved"' in sent[2].content


# --- 2: asking again --------------------------------------------------------------------------


def test_asking_again_says_what_has_changed_since_the_question_failed(client, script, monkeypatch):  # noqa: F811
    requests = watched(script)
    conversation = new(client)
    script.steps = [says("One."), LLMUnavailableError("down"), says("Two."), says("Three.")]
    told(client, conversation, text="First")
    events(send(client, conversation, text="Second").text)
    add_category("Street Food")
    mode(client, conversation, "answer")
    told(client, conversation, retry=True)
    question = requests[-1][0][-1].content
    assert "Street Food" in question and "Only answers" in question and question.endswith("Second")
    told(client, conversation, text="Third")
    assert_only_added_to(requests[-2:])


def test_asking_again_forgets_what_no_longer_holds_and_tells_a_decision(client, script):  # noqa: F811
    one, *_ = payments()
    requests = watched(script)
    conversation = new(client)
    script.steps = [asks(notes(one)), LLMUnavailableError("down"), says("Yes.")]
    change = the_change(told(client, conversation, text="Note it"))
    mode(client, conversation, "answer")
    events(send(client, conversation, text="Is it done?").text)
    mode(client, conversation, "ask")
    decide(client, change)
    told(client, conversation, retry=True)
    sent = requests[-1][0]
    assert sent[-1].content == "Is it done?"
    assert [json.loads(m.content)["status"] for m in sent if m.role == "tool"] == ["waiting", "approved"]


# --- 4: a reply is one message, however the turn ends -------------------------------------------


def two_calls():
    from finance_copilot.chat.types import Reply

    return Reply("Looking.", (call("list_accounts", id="a"), call("list_rules", id="b")))


@pytest.mark.parametrize("ending", ["failed", "stopped"])
def test_a_reply_of_two_calls_is_stored_as_it_was_sent(client, script, ending):  # noqa: F811
    requests = watched(script)
    conversation = new(client)

    def end(messages, deadline):
        if ending == "failed":
            raise LLMUnavailableError("down")
        turn.stop(conversation)
        return says("Never shown.")

    script.steps = [two_calls(), end, says("Fine.")]
    events(send(client, conversation, text="Look").text)
    told(client, conversation, text="Again")
    before, after = requests[1][0], requests[2][0]
    assert after[:len(before)] == before


def test_a_stop_between_two_calls_keeps_the_one_that_ran(client, script, monkeypatch):  # noqa: F811
    requests = watched(script)
    conversation = new(client)
    script.steps = [two_calls(), says("Fine.")]
    stops = [True]
    around_the_tool(monkeypatch, after=lambda: stops and stops.pop() and turn.stop(conversation))
    events(send(client, conversation, text="Look").text)
    script.steps = [says("Fine.")]
    told(client, conversation, text="Again")
    sent = requests[-1][0]
    (reply,) = [m for m in sent if m.tool_calls]
    assert [c.id for c in reply.tool_calls] == ["a"] and reply.content == "Looking."
    assert [m.tool_call_id for m in sent if m.role == "tool"] == ["a"]
    assert [m.content for m in sent if m.role == "assistant"] == ["Looking."]


# --- 5: changes not asked for ------------------------------------------------------------------


def test_the_person_is_told_how_many_changes_were_not_asked_for(client, script):  # noqa: F811
    one, *_ = payments()
    requests = watched(script)
    conversation = new(client)
    script.steps = [asks(*(notes(one, f"n{n}", id=f"c{n}") for n in range(11))), says("Ok.")]
    message = told(client, conversation, text="Eleven notes")
    assert message["text"] == "3 more changes were not asked for. Ask again for them."
    assert message["figures"] == [] and len(message["blocks"]) == 8
    told(client, conversation, text="The rest?")
    results_ = [m.content for m in requests[-1][0] if m.role == "tool"]
    assert sum("at most 8" in r for r in results_) == 3


def test_one_change_not_asked_for_when_time_ran_out(client, script, monkeypatch):  # noqa: F811
    one, two, _ = payments()
    now = [0.0]
    monkeypatch.setattr(loop, "time", types.SimpleNamespace(monotonic=lambda: now[0]))
    around_the_tool(monkeypatch, after=lambda: now.__setitem__(0, loop.TURN_TIMEOUT_S + 1))
    script.steps = [asks(notes(one, "a"), notes(two, "b", id="c2"))]
    message = told(client, new(client), text="Two notes")
    assert message["text"] == "1 more change was not asked for. Ask again for it."
    assert len(message["blocks"]) == 1


def test_reads_that_were_not_run_are_no_changes(client, script):  # noqa: F811
    one, *_ = payments()
    script.steps = [asks(notes(one), *(call("list_accounts", id=f"r{n}") for n in range(9)))]
    assert told(client, new(client), text="Note and look")["text"] == ""


# --- 8 and 9 ------------------------------------------------------------------------------------


def test_a_conversation_that_had_a_real_question_is_not_retitled(client, script):  # noqa: F811
    conversation = new(client)
    script.steps = [says("One."), says("Two.")]
    told(client, conversation, text="How much did I spend?")
    conn = get_connection()
    conn.execute("UPDATE chat_conversations SET title = 'hello'")
    conn.commit()
    conn.close()
    told(client, conversation, text="And in March?")
    assert titles(client) == ["hello"]


def test_an_older_conversation_gone_on_with_keeps_its_start(client, script, monkeypatch):  # noqa: F811
    one, *_ = payments()
    requests = watched(script)
    conversation = new(client)
    monkeypatch.setenv("FC_TODAY", "2026-05-05")
    script.steps = [asks(notes(one)), says("Written."), says("Yes.")]
    change = the_change(told(client, conversation, text="Note it"))
    conn = get_connection()
    conn.execute("UPDATE chat_messages SET turn_json = NULL WHERE role = 'user'")
    conn.commit()
    conn.close()
    decide(client, change)
    told(client, conversation, after=change)
    monkeypatch.setenv("FC_TODAY", "2026-05-06")
    told(client, conversation, text="And now?")
    assert_only_added_to(requests[1:])
    assert "2026-05-06" in requests[-1][0][-1].content


# --- 10 -------------------------------------------------------------------------------------------


def test_a_greeting_says_nothing_of_hidden_amounts(client, hosted):  # noqa: F811
    requests = watched(hosted)
    hosted.steps = [says("Hello.")]
    told(client, new(client), text="hello")
    assert "AMOUNT_" not in said(requests[0])


def test_words_beside_calls_refused_at_the_limit_are_not_the_answer(client, script):  # noqa: F811
    from finance_copilot.chat.types import Reply

    requests = watched(script)
    conversation = new(client)
    script.steps = [asks(call("list_accounts", id=f"c{n}")) for n in range(8)]
    script.steps.append(Reply("Let me look once more.", (call("list_accounts", id="last"),)))
    message = told(client, conversation, text="Look")
    assert message["text"] == "" and message["stopped"] == turn.STOPPED["too_many_steps"]
    script.steps = [says("Ok.")]
    told(client, conversation, text="Again")
    assert "once more" not in said(requests[-1])
