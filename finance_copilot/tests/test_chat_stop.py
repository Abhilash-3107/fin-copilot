"""Stop reaches the turn however the request ends."""
from __future__ import annotations

import asyncio
import queue
from types import SimpleNamespace

import pytest
from chat_helpers import says
from test_chat_changes import script, told  # noqa: F401
from test_chat_routes import client, model, new  # noqa: F401

from finance_copilot.api.routes import chat
from finance_copilot.chat import turn
from finance_copilot.chat.cancel import Cancel


def a_turn() -> SimpleNamespace:
    events: queue.Queue = queue.Queue()
    events.put(("text", {"text": "Half"}))
    return SimpleNamespace(events=events, cancel=Cancel())


@pytest.mark.parametrize("version", ["2.3", "2.4"])  # the two ways the server hears that it was closed
def test_a_request_closed_while_words_are_being_sent_stops_the_turn_at_once(version):
    """The generator is then waiting at its `yield`: nothing runs in it until Python
    collects it, which can be seconds later."""
    started = a_turn()
    sending = asyncio.Event()

    async def closed() -> dict:
        await sending.wait()
        return {"type": "http.disconnect"}

    async def send(message) -> None:
        if message.get("body"):
            sending.set()
            if version == "2.4":
                raise OSError("closed")
            await asyncio.Event().wait()

    async def run():
        request = SimpleNamespace(is_disconnected=lambda: asyncio.sleep(0, False))
        response = chat._Answer(request, started)
        try:
            await asyncio.wait_for(response({"type": "http", "asgi": {"spec_version": version}}, closed, send), 5)
        except Exception as e:  # a closed request is told to the server as one
            assert type(e).__name__ == "ClientDisconnect"
        return response, started.cancel.event.is_set()  # held, so that it is not collected

    assert asyncio.run(run())[1]


def test_a_conversation_never_looks_finished_with_its_answer_missing(client, script, monkeypatch):  # noqa: F811
    """The turn ends between the two reads: seen as running, it is read again."""
    conversation = new(client)
    script.steps = [says("Hello.")]
    told(client, conversation, text="Hi")
    real, ended = chat.store.get, []

    def get(conn, found):
        ended.append(True)  # it ends while the messages are being read
        return real(conn, found)

    monkeypatch.setattr(chat.store, "get", get)
    monkeypatch.setattr(turn, "running", lambda _: not ended)
    assert client.get(f"/api/chat/conversations/{conversation}").json()["running"] is True
