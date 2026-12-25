"""What a model can send that no later request, file or screen could carry: a number too
large to hold, nesting too deep to walk, half a character. None of it costs an answer, or
the conversation it is in."""
from __future__ import annotations

import json
from pathlib import Path

import pytest
from chat_helpers import delta, ndjson, sse
from test_chat_routes import answer, ask, client, model, new, passed  # noqa: F401

from finance_copilot import local_llm
from finance_copilot.chat import local_chat
from finance_copilot.chat.providers.ollama import OllamaProvider
from finance_copilot.config import settings
from finance_copilot.db.connection import get_connection

ADAPTERS = ("openai", "ollama", "ollama-grammar", "local")

ARGUMENTS = {
    "digits": '{"a":' + "9" * 5000 + "}",
    "deep": '{"a":' + "[" * 100_000 + "]" * 100_000 + "}",
    "nested": '{"a":' + "[" * 2000 + "]" * 2000 + "}",  # parses, and is too deep to walk
    "huge": '{"filter":{"amount":{"min":' + "9" * 400 + "}}}",
    "negative": '{"filter":{"amount":{"min":-' + "9" * 400 + "}}}",
}


class Fake:
    """One adapter's side of the wire: what the model says goes in, what it was sent comes out."""

    def __init__(self, name, server, monkeypatch):
        self.name, self.server = name, server
        self.local: list[str] = []
        self.sent: list = []

    def call(self, arguments: str) -> None:
        """The model asks for search_payments with `arguments`, written out as they are."""
        if self.name == "openai":
            call = {"index": 0, "id": "c1", "function": {"name": "search_payments", "arguments": arguments}}
            self.server.responses.append({"lines": sse(delta(tool_calls=[call]), delta(finish="tool_calls"))})
        elif self.name == "ollama":
            line = ('{"message":{"role":"assistant","content":"","tool_calls":[{"function":'
                    '{"name":"search_payments","arguments":' + arguments + "}}]}}")
            self.server.responses.append({"lines": [line, *ndjson({"done": True})]})
        else:
            self._text(['{"tool":"search_payments","arguments":' + arguments + "}"])

    def say(self, *pieces: str) -> None:
        """The model answers, in the pieces given."""
        if self.name == "openai":
            self.server.responses.append(answer(*pieces))
        elif self.name == "ollama":
            said = [{"message": {"role": "assistant", "content": p}} for p in pieces]
            self.server.responses.append({"lines": ndjson(*said, {"done": True})})
        else:
            written = [json.dumps(p)[1:-1] for p in pieces]
            self._text(['{"answer":"', *written, '"}'])

    def say_raw(self, *pieces: str) -> None:
        """An answer under a grammar whose pieces carry `pieces` as characters, not escapes."""
        self._text(['{"answer":"', *pieces, '"}'])

    def _text(self, pieces: list[str]) -> None:
        if self.name == "local":
            self.local.append(pieces)
            return
        said = [{"message": {"role": "assistant", "content": p}} for p in pieces]
        self.server.responses.append({"lines": ndjson(*said, {"done": True})})


@pytest.fixture(params=ADAPTERS)
def fake(request, model, monkeypatch):  # noqa: F811
    name = request.param
    made = Fake(name, model, monkeypatch)
    if name.startswith("ollama"):
        monkeypatch.setattr(settings, "llm_provider", "ollama")
        monkeypatch.setattr(settings, "ollama_url", model.url)
        monkeypatch.setattr(settings, "ollama_model", "q")
        capabilities = ["completion", "tools"] if name == "ollama" else ["completion"]
        monkeypatch.setattr(OllamaProvider, "_show", lambda self, deadline: {"capabilities": capabilities})
    elif name == "local":
        monkeypatch.setattr(settings, "llm_provider", "local")
        monkeypatch.setattr(local_llm, "extra_installed", lambda: True)
        monkeypatch.setattr(local_llm, "model_path", lambda: Path(__file__))  # any file that is there

        def stream(messages, schema, **kwargs):
            made.sent.append(messages)
            yield from made.local.pop(0)

        monkeypatch.setattr(local_chat, "stream", stream)
    return made


def goes(client, conversation, text):  # noqa: F811
    name, data = ask(client, conversation, text)[-1]
    assert name == "done", data
    return data["message"]


def agreed(client, fake, monkeypatch, hidden: bool):  # noqa: F811
    if hidden:
        monkeypatch.setattr(settings, "llm_model", "m-cloud")
        monkeypatch.setattr(settings, "ollama_model", "q-cloud")
    passed(hosted_model=hidden)
    if hidden:
        assert client.put("/api/chat/settings", json={"agree": True}).status_code == 200


def tool_results(conversation_id: str) -> list[str]:
    conn = get_connection()
    rows = conn.execute(
        "SELECT turn_json FROM chat_messages WHERE conversation_id = ? AND turn_json IS NOT NULL",
        (conversation_id,)).fetchall()
    conn.close()
    return [m["content"] for r in rows for m in json.loads(r[0]) if m["role"] == "tool"]


@pytest.mark.parametrize("hidden", [False, True], ids=["own", "hidden"])
@pytest.mark.parametrize("kind", ARGUMENTS)
def test_a_call_nothing_could_carry_is_refused_and_the_conversation_goes_on(
        client, fake, monkeypatch, kind, hidden):  # noqa: F811
    if hidden and fake.name == "local":
        pytest.skip("the built-in model is on this computer")
    agreed(client, fake, monkeypatch, hidden)
    conversation = new(client)
    fake.call(ARGUMENTS[kind])
    fake.say("ok one")
    assert goes(client, conversation, "x")["text"] == "ok one"
    [result] = tool_results(conversation)
    assert "error" in json.loads(result)
    fake.say("ok two")
    assert goes(client, conversation, "again")["text"] == "ok two"


@pytest.mark.parametrize("number", ["9" * 400, "-" + "9" * 400], ids=["huge", "negative"])
def test_a_conversation_that_already_holds_such_a_call_can_be_asked_again(
        client, fake, monkeypatch, number):  # noqa: F811
    if fake.name == "local":
        pytest.skip("the built-in model is on this computer")
    agreed(client, fake, monkeypatch, True)
    conversation = new(client)
    fake.call('{"filter":{"amount":{"min":1234}}}')
    fake.say("ok one")
    goes(client, conversation, "x")
    conn = get_connection()
    row = conn.execute("SELECT id, turn_json FROM chat_messages WHERE role = 'assistant'").fetchone()
    stored = row["turn_json"].replace('"min": 1234', f'"min": {number}')
    assert stored != row["turn_json"]
    conn.execute("UPDATE chat_messages SET turn_json = ? WHERE id = ?", (stored, row["id"]))
    conn.commit()
    conn.close()
    fake.say("ok two")
    assert goes(client, conversation, "again")["text"] == "ok two"


@pytest.mark.parametrize("developer", [False, True])
def test_half_a_character_in_an_answer_is_replaced(client, fake, developer):  # noqa: F811
    passed()
    assert client.put("/api/config", json={"dev_mode": developer}).status_code == 200
    conversation = new(client)
    fake.say("a \ud800 b")
    assert goes(client, conversation, "x")["text"] == "a \ufffd b"
    fake.say("ok")
    goes(client, conversation, "again")


def test_a_character_that_arrives_in_two_halves_is_put_together(client, fake):  # noqa: F811
    passed()
    conversation = new(client)
    (fake.say_raw if fake.name in ("ollama-grammar", "local") else fake.say)("a \ud83d", "\ude00 b \udc00", "c \ud83d")
    assert goes(client, conversation, "x")["text"] == "a \U0001F600 b \ufffdc \ufffd"
