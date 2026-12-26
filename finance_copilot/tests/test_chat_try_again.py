""""Try again" on a finished answer: the old one stays until the new one is whole."""
from __future__ import annotations

import threading

import pytest
from chat_helpers import asks, call, says
from test_chat_changes import (  # noqa: F401
    around_the_tool,
    decide,
    hosted,
    note,
    notes,
    payments,
    script,
    send,
    the_change,
    told,
    waiting,
)
from test_chat_routes import client, events, model, new, saved  # noqa: F401
from test_chat_sent import add_category, watched

from finance_copilot.chat import turn
from finance_copilot.pipeline.llm import LLMRequestRejected, LLMUnavailableError


def shown(client, conversation) -> list[tuple[str, str, str | None]]:  # noqa: F811
    found = client.get(f"/api/chat/conversations/{conversation}").json()["messages"]
    return [(m["role"], m["text"].strip(), m["stopped"]) for m in found]


def answered(client, script, *then):  # noqa: F811
    conversation = new(client)
    script.steps = [says("Zero."), says("Old."), *then]
    told(client, conversation, text="Before")
    told(client, conversation, text="Question")
    return conversation


OLD = [("user", "Before", None), ("assistant", "Zero.", None), ("user", "Question", None), ("assistant", "Old.", None)]


def test_a_finished_answer_is_asked_again_without_it(client, script):  # noqa: F811
    requests = watched(script)
    conversation = answered(client, script, says("New."))
    assert told(client, conversation, retry=True)["text"].strip() == "New."
    assert [(m.role, m.content) for m in requests[-1][0]] == [(m.role, m.content) for m in requests[1][0]]
    assert shown(client, conversation) == [*OLD[:3], ("assistant", "New.", None)]


@pytest.mark.parametrize("failure", [
    LLMUnavailableError("down"), LLMRequestRejected("no"), RuntimeError("broke")])
def test_the_old_answer_stays_when_the_new_one_fails(client, script, failure):  # noqa: F811
    conversation = answered(client, script, failure)
    before = saved("SELECT id, role, text, turn_json, shown_json, stopped FROM chat_messages ORDER BY rowid")
    add_category("Street Food")  # the note that would have been written
    name, data = events(send(client, conversation, retry=True).text)[-1]
    assert name == "error" and data["kept"] is True and data["can_retry"] is True and data["message"]
    assert shown(client, conversation) == OLD
    assert saved("SELECT id, role, text, turn_json, shown_json, stopped FROM chat_messages ORDER BY rowid") == before


def test_the_old_answer_stays_when_the_model_runs_in_circles(client, script):  # noqa: F811
    conversation = answered(client, script, *[asks(call("list_accounts", id=f"c{n}")) for n in range(9)])
    assert events(send(client, conversation, retry=True).text)[-1][1]["kept"] is True
    assert shown(client, conversation) == OLD


def test_stopped_before_a_word_the_old_answer_stays(client, script):  # noqa: F811
    def stop(messages, deadline):
        turn.stop(conversation)
        return says("")

    conversation = answered(client, script, stop)
    events(send(client, conversation, retry=True).text)
    assert shown(client, conversation) == OLD


def test_stopped_after_words_the_new_part_takes_its_place(client, script):  # noqa: F811
    conversation = answered(client, script, says("Half of it"))
    real = script.complete

    def stopping(messages, tools, *, deadline):
        for event in real(messages, tools, deadline=deadline):
            yield event
            turn.stop(conversation)

    script.complete = stopping
    events(send(client, conversation, retry=True).text)
    last = shown(client, conversation)[-1]
    assert last[1].startswith("Half") and last[2] == turn.STOPPED["stopped"] and len(shown(client, conversation)) == 4


def test_the_old_answer_is_there_while_the_new_one_is_written(client, script):  # noqa: F811
    seen = []

    def look(messages, deadline):
        seen.append(shown(client, conversation))
        return says("New.")

    conversation = answered(client, script, look)
    told(client, conversation, retry=True)
    assert seen == [OLD]


def test_of_two_at_once_one_runs(client, script):  # noqa: F811
    inside, leave = threading.Event(), threading.Event()

    def slow(messages, deadline):
        inside.set()
        assert leave.wait(10)
        return says("New.")

    conversation = answered(client, script, slow)
    first = []
    thread = threading.Thread(target=lambda: first.append(send(client, conversation, retry=True)))
    thread.start()
    assert inside.wait(10)
    second = send(client, conversation, retry=True)
    leave.set()
    thread.join(10)
    assert second.status_code == 409 and events(first[0].text)[-1][0] == "done"
    assert shown(client, conversation) == [*OLD[:3], ("assistant", "New.", None)]


@pytest.mark.parametrize("state", ["waiting", "approved", "declined"])
def test_an_answer_that_holds_a_change_is_not_asked_again(client, script, state):  # noqa: F811
    one, *_ = payments()
    conversation = new(client)
    script.steps = [asks(notes(one)), says("Written.")]
    change = the_change(told(client, conversation, text="Note it"))
    if state != "waiting":
        decide(client, change, approve=state == "approved")
    refused = send(client, conversation, retry=True)
    assert refused.status_code == 409 and "change" in refused.json()["detail"]
    if state == "approved":  # nor once it has been gone on from
        told(client, conversation, after=change)
        assert send(client, conversation, retry=True).status_code == 409


def test_a_change_asked_for_by_the_new_answer_is_never_hidden_by_the_old_one(client, script, monkeypatch):  # noqa: F811
    one, *_ = payments()
    conversation = answered(client, script, asks(notes(one)))
    around_the_tool(monkeypatch, after=lambda: turn.stop(conversation))
    events(send(client, conversation, retry=True).text)
    last = client.get(f"/api/chat/conversations/{conversation}").json()["messages"][-1]
    assert [b["kind"] for b in last["blocks"]] == ["change"] and waiting(client) and note(one) is None
    assert last["stopped"] and len(shown(client, conversation)) == 4


def test_hidden_amounts_hold_for_the_second_asking(client, hosted):  # noqa: F811
    requests = watched(hosted)
    conversation = new(client)
    hosted.steps = [says("Old."), says("New.")]
    told(client, conversation, text="First")
    add_category("Club 48213")
    told(client, conversation, retry=True)
    sent = "".join(m.content for m in requests[-1][0])
    assert "48213" not in sent and "Club AMOUNT_" in sent and "Old." not in sent


def test_with_saving_off_nothing_reaches_the_disk(client, script):  # noqa: F811
    assert client.put("/api/chat/settings", json={"save": False}).status_code == 200
    conversation = answered(client, script, LLMUnavailableError("down"), says("New."))
    events(send(client, conversation, retry=True).text)
    assert shown(client, conversation) == OLD
    told(client, conversation, retry=True)
    assert shown(client, conversation)[-1] == ("assistant", "New.", None)
    assert saved("SELECT COUNT(*) FROM chat_messages") == [(0,)]


@pytest.mark.parametrize("ending", ["answers", "fails"])
def test_deleted_meanwhile_nothing_is_left(client, script, ending):  # noqa: F811
    def delete(messages, deadline):
        assert client.delete(f"/api/chat/conversations/{conversation}").status_code == 200
        if ending == "fails":
            raise LLMUnavailableError("down")
        return says("New.")

    conversation = answered(client, script, delete)
    events(send(client, conversation, retry=True).text)
    assert saved("SELECT COUNT(*) FROM chat_messages") == [(0,)]
    assert client.get(f"/api/chat/conversations/{conversation}").status_code == 404
