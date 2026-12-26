""""Only answers" as a setting of the app, and as a mode sent with a message."""
from __future__ import annotations

import json

import pytest
from chat_helpers import asks, says
from test_chat_changes import (  # noqa: F401
    note,
    notes,
    payments,
    script,
    send,
    the_change,
    told,
    waiting,
)
from test_chat_routes import client, events, model, new  # noqa: F401
from test_chat_sent import watched


def setting(client, on: bool) -> None:  # noqa: F811
    response = client.put("/api/chat/settings", json={"only_answers": on})
    assert response.status_code == 200 and response.json()["only_answers"] is on


def refused(requests) -> bool:
    return "Only answers" in json.loads([m for m in requests[-1][0] if m.role == "tool"][-1].content).get("error", "")


def test_it_is_off_until_the_person_turns_it_on(client):  # noqa: F811
    assert client.get("/api/chat/status").json()["only_answers"] is False
    setting(client, True)
    assert client.get("/api/chat/status").json()["only_answers"] is True
    # Another setting leaves it as it is.
    client.put("/api/chat/settings", json={"save": True})
    assert client.get("/api/chat/status").json()["only_answers"] is True


@pytest.mark.parametrize("on, conversation_mode, sent_mode, only", [
    (False, "ask", None, False),
    (True, "ask", None, True),
    (False, "answer", None, True),  # chosen for it before there was a setting
    (True, "ask", "ask", True),  # another tab, which has not heard of the switch
    (True, "answer", "ask", True),
    (False, "ask", "answer", True),
    (False, "answer", "ask", False),
])
def test_the_setting_always_holds_and_a_mode_sent_wins_over_the_conversations(client, script, on, conversation_mode, sent_mode, only):  # noqa: F811
    one, *_ = payments()
    requests = watched(script)
    conversation = new(client, mode=conversation_mode)
    setting(client, on)
    script.steps = [asks(notes(one)), says("So.")]
    body = {"text": "Note it", **({"mode": sent_mode} if sent_mode else {})}
    message = told(client, conversation, **body)
    assert bool(message["blocks"]) is not only and bool(waiting(client)) is not only and note(one) is None
    question = [m for m in requests[0][0] if m.role == "user"][-1].content
    assert ("Only answers" in question) is only
    if only:
        assert refused(requests)


@pytest.mark.parametrize("sent_mode", [None, "ask"])
def test_switched_on_while_a_turn_runs_it_holds(client, script, sent_mode):  # noqa: F811
    one, *_ = payments()
    requests = watched(script)
    conversation = new(client)
    script.steps = [asks(notes(one, "a"))]
    change = the_change(told(client, conversation, text="Note it"))
    client.post(f"/api/changes/{change}/decide", json={"approve": True, "remember": "always"})

    def switch(messages, deadline):
        setting(client, True)
        return asks(notes(one, "b"))

    script.steps = [switch, says("No.")]
    body = {"text": "Again", **({"mode": sent_mode} if sent_mode else {})}
    assert told(client, conversation, **body)["blocks"] == []
    assert note(one) == "a" and refused(requests)


def test_a_change_always_allowed_is_not_made_from_a_tab_that_missed_the_switch(client, script):  # noqa: F811
    one, *_ = payments()
    requests = watched(script)
    conversation = new(client)
    script.steps = [asks(notes(one, "a"))]
    change = the_change(told(client, conversation, text="Note it"))
    client.post(f"/api/changes/{change}/decide", json={"approve": True, "remember": "always"})
    setting(client, True)
    script.steps = [asks(notes(one, "b")), says("No.")]
    assert told(client, conversation, text="Again", mode="ask")["blocks"] == []
    assert note(one) == "a" and refused(requests)


def test_retry_and_going_on_are_read_as_they_are_taken(client, script):  # noqa: F811
    one, two, _ = payments()
    requests = watched(script)
    conversation = new(client)
    script.steps = [asks(notes(one))]
    change = the_change(told(client, conversation, text="Note it"))
    client.post(f"/api/changes/{change}/decide", json={"approve": True})
    setting(client, True)
    script.steps = [asks(notes(two, id="c2")), says("No.")]
    assert told(client, conversation, after=change)["blocks"] == []
    assert refused(requests) and note(two) is None


def test_a_mode_that_is_neither_is_refused(client):  # noqa: F811
    conversation = new(client)
    assert client.post(f"/api/chat/conversations/{conversation}/messages",
                       json={"text": "q", "mode": "all"}).status_code == 422
