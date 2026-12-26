"""What a conversation sends is only ever added to (chat/turn.py, chat/start.py).

A provider caches the part of a request that repeats the one before, so the tools and the
system message are the same bytes on every call, and nothing already sent is edited.
"""
from __future__ import annotations

import json

from chat_helpers import asks, call, says
from test_chat_changes import (  # noqa: F401
    decide,
    hosted,
    notes,
    payments,
    rows,
    script,
    send,
    the_change,
    told,
    waiting,
)
from test_chat_routes import client, events, model, new, saved  # noqa: F401

from finance_copilot import changes
from finance_copilot.db.connection import get_connection


def watched(provider) -> list:
    """Each request as (the messages, the tools), as they were handed to the provider."""
    requests = []
    complete = provider.complete

    def noting(messages, tools, *, deadline):
        requests.append((list(messages),
                         json.dumps([[t.name, t.description, t.schema] for t in tools], ensure_ascii=False)))
        return complete(messages, tools, deadline=deadline)

    provider.complete = noting
    return requests


def add_category(name: str, under: str = "Food & Dining") -> None:
    conn = get_connection()
    parent = conn.execute("SELECT id FROM categories WHERE name = ?", (under,)).fetchone()[0]
    changes.apply_now(conn, "create_subcategory", {"parent_id": parent, "name": name})
    conn.commit()
    conn.close()


def assert_only_added_to(requests: list) -> None:
    for n, ((before, tools), (after, tools_after)) in enumerate(zip(requests, requests[1:], strict=False)):
        assert tools_after == tools, f"the tools of request {n + 1} differ"
        assert after[:len(before)] == before, f"request {n + 1} does not begin with the one before"


def test_a_long_conversation_is_only_added_to(client, script, monkeypatch):  # noqa: F811
    one, two, three = payments()
    requests = watched(script)
    conversation = new(client)

    def ask(text):
        return told(client, conversation, text=text)

    march = call("get_overview", {"period": {"month": "2026-03"}})
    script.steps = [asks(march), says("That much."), asks(notes(one)), says("Written."),
                    asks(call("search_payments", {"limit": 5})), says("Here."), says("Nothing."),
                    asks(call("set_category", {"category": "Street Food", "transaction_ids": [two]},
                              id="m1")), says("Added."),
                    asks(call("set_category", {"category": "Shopping", "transaction_ids": [three]}, id="m2")),
                    says("I cannot."), says("Another day."), says("Ok.")]
    ask("How much on food in March?")
    change = the_change(ask("Note the first one"))
    assert decide(client, change).status_code == 200
    told(client, conversation, after=change)
    ask("Show me some payments")
    add_category("Street Food")
    ask("Anything new?")
    note = requests[-1][0][-1].content
    assert note.endswith("Anything new?") and "Street Food" in note
    assert "Street Food" not in requests[-1][0][0].content, "the start is not edited"

    # The new name is one a change may take at once.
    script.steps[0] = asks(call("set_category", {"category": "Food & Dining", "subcategory": "Street Food",
                                                 "transaction_ids": [two]}, id="m1"))
    moved = the_change(ask("Put the second one in Street Food"))
    assert waiting(client) == [moved]
    decide(client, moved, approve=False)
    script.steps = script.steps[1:]

    assert client.patch(f"/api/chat/conversations/{conversation}", json={"mode": "answer"}).status_code == 200
    before = rows()
    ask("Move the third one")
    assert "Only answers" in requests[-2][0][-1].content
    assert "Only answers" in requests[-1][0][-1].content and requests[-1][0][-1].role == "tool"
    assert rows() == before and waiting(client) == []

    client.patch(f"/api/chat/conversations/{conversation}", json={"mode": "ask"})
    monkeypatch.setenv("FC_TODAY", "2026-05-06")
    ask("And today?")
    assert "2026-05-06" in requests[-1][0][-1].content and "asked for again" in requests[-1][0][-1].content
    ask("And still?")
    assert requests[-1][0][-1].content == "And still?"

    assert not script.steps
    assert_only_added_to(requests)
    # Results stay whole, however old.
    first = [m for m in requests[-1][0] if m.role == "tool"][0]
    assert json.loads(first.content)["rows"]


def test_a_change_is_told_after_its_waiting_result_which_stays(client, script):  # noqa: F811
    one, *_ = payments()
    requests = watched(script)
    conversation = new(client)
    script.steps = [asks(notes(one)), says("Still there."), says("Written."), says("Undone.")]
    change = the_change(told(client, conversation, text="Note it"))
    told(client, conversation, text="Is it done?")
    assert decide(client, change).status_code == 200
    told(client, conversation, text="And now?")
    found = [json.loads(m.content) for m in requests[-1][0] if m.role == "tool"]
    assert [r["status"] for r in found] == ["waiting", "approved"]
    assert requests[-1][0][-1].content == "And now?"
    assert client.post(f"/api/changes/{change}/undo").status_code == 200
    told(client, conversation, text="Did I undo it?")
    found = [json.loads(m.content) for m in requests[-1][0] if m.role == "tool"]
    assert [r["status"] for r in found] == ["waiting", "approved", "undone"]
    ids = [c.id for m in requests[-1][0] for c in m.tool_calls]
    assert len(ids) == len(set(ids))
    assert_only_added_to(requests)


def test_a_conversation_from_before_this_version_goes_on(client, script):  # noqa: F811
    one, *_ = payments()
    requests = watched(script)
    conversation = new(client)
    script.steps = [asks(notes(one)), says("Yes.")]
    change = the_change(told(client, conversation, text="Note it"))
    conn = get_connection()
    conn.execute("UPDATE chat_messages SET turn_json = NULL WHERE role = 'user'")
    conn.commit()
    conn.close()
    decide(client, change)
    told(client, conversation, text="Done?")
    sent = requests[-1][0]
    assert sent[0].content.startswith("You are") and sent[-1].content == "Done?"
    assert [json.loads(m.content)["status"] for m in sent if m.role == "tool"] == ["waiting", "approved"]


def test_an_unsaved_conversation_keeps_its_start_in_memory_only(client, script, monkeypatch):  # noqa: F811
    requests = watched(script)
    assert client.put("/api/chat/settings", json={"save": False}).status_code == 200
    conversation = new(client)
    script.steps = [says("One."), says("Two.")]
    told(client, conversation, text="First")
    monkeypatch.setenv("FC_TODAY", "2026-05-06")
    told(client, conversation, text="Second")
    assert saved("SELECT COUNT(*) FROM chat_messages") == [(0,)]
    assert_only_added_to(requests)


def test_a_stop_and_a_retry_are_only_added_to(client, script):  # noqa: F811
    from finance_copilot.pipeline.llm import LLMUnavailableError

    requests = watched(script)
    conversation = new(client)
    script.steps = [says("One."), asks(call("list_accounts")), LLMUnavailableError("down"), says("Two."),
                    says("Three.")]
    told(client, conversation, text="First")
    assert events(send(client, conversation, text="Second").text)[-1][0] == "error"
    told(client, conversation, retry=True)
    told(client, conversation, text="Third")
    # The failed answer's lookup goes with it; everything before the question stays.
    head = requests[1][0]
    assert requests[3][0] == head
    assert_only_added_to([requests[0], requests[1]])
    assert_only_added_to([requests[3], requests[4]])


def test_a_name_in_a_note_is_hidden_like_the_rest(client, hosted):  # noqa: F811
    requests = watched(hosted)
    conversation = new(client)
    hosted.steps = [says("One."), says("Two.")]
    told(client, conversation, text="First")
    add_category("Club 48213")
    told(client, conversation, text="Second")
    sent = json.dumps([m.content for m in requests[-1][0]])
    assert "48213" not in sent and "Club AMOUNT_" in requests[-1][0][-1].content
    assert_only_added_to(requests)
