"""One turn of a conversation, on its own thread and connection, told as events.

The question is stored before it is asked, and the answer in one write at the end, however
it ended. No write is open while the model is asked.
"""
from __future__ import annotations

import json
import logging
import queue
import sqlite3
import threading
import time
from dataclasses import asdict

from finance_copilot import clock
from finance_copilot.actions import ActionError
from finance_copilot.chat import cancel, shown, store, tools
from finance_copilot.chat.amounts import PROMPT, Hidden, Names
from finance_copilot.chat.loop import compact_json, run_turn
from finance_copilot.chat.prompt import system_prompt
from finance_copilot.chat.providers import constrained
from finance_copilot.chat.types import (
    ChatProvider,
    Message,
    TextDelta,
    Tool,
    ToolCall,
    ToolFinished,
    ToolStarted,
    TurnDone,
)
from finance_copilot.db.connection import get_connection
from finance_copilot.pipeline.llm import LLMRequestRejected, LLMUnavailableError

logger = logging.getLogger(__name__)

# The changes come in part E: until then a turn only reads, in both modes.
OFFERED = tools.NAMES[:14]

UNKNOWN_WINDOW = 32_000  # for a hosted model that does not say
_ANSWER_ROOM = 2_000
_FULL_TURNS = 2  # the results of older turns are sent as their facts only
_CHARS_A_TOKEN = 3  # on the careful side, for JSON and names

STOPPED = {
    "stopped": "You stopped this answer.",
    "replaced": "Your data was restored or deleted while this was being answered. Ask again.",
    "out_of_time": "This took too long, so it was stopped.",
    "too_many_steps": "I could not finish this answer.",
    "bad_tool_calls": "I could not finish this answer.",
    "unreachable": "The model could not be reached.",
    "rejected": "The model could not finish this answer.",
    "failed": "This answer could not be finished.",
}


class Busy(Exception):
    """A turn is running that this one must wait for. The message is for the person."""


_lock = threading.Lock()
_running: dict[str, Turn] = {}  # by conversation id


def _claim(turn: Turn) -> None:
    with _lock:
        if turn.conversation_id in _running:
            raise Busy("This conversation is still answering.")
        if turn.provider.provider == "local" and any(t.provider.provider == "local" for t in _running.values()):
            raise Busy("The built-in model is answering another question. Try again when it finishes.")
        _running[turn.conversation_id] = turn


def _release(turn: Turn) -> None:
    with _lock:
        if _running.get(turn.conversation_id) is turn:
            del _running[turn.conversation_id]


def stop(conversation_id: str | None = None) -> None:
    """Stop the turn of one conversation, or with no id every turn."""
    with _lock:
        found = [t for key, t in _running.items() if conversation_id in (None, key)]
    for turn in found:
        turn.cancel.set()


# --- history -----------------------------------------------------------------------------


def _stored(message: dict) -> Message:
    calls = tuple(ToolCall(**c) for c in message.get("tool_calls") or ())
    return Message(**{**message, "tool_calls": calls})


def past_turns(messages: list[dict]) -> list[list[Message]]:
    """Each earlier question with what the model did about it."""
    turns: list[list[Message]] = []
    for row in messages:
        if row["role"] == "user":
            turns.append([Message("user", row["text"])])
        elif turns:
            turns[-1] += [_stored(m) for m in json.loads(row["turn_json"] or "[]")]
    return turns


def _facts_only(message: Message) -> Message:
    if message.role != "tool":
        return message
    result = json.loads(message.content)
    kept = {k: result[k] for k in ("facts", "error") if k in result}
    return Message("tool", compact_json(kept), tool_call_id=message.tool_call_id, tool_name=message.tool_name)


def _size(messages: list[Message]) -> int:
    chars = sum(
        len(m.content) + sum(len(c.name) + len(json.dumps(c.arguments)) for c in m.tool_calls) + 16
        for m in messages)
    return chars // _CHARS_A_TOKEN


def history(provider: ChatProvider, system: str, turns: list[list[Message]], question: str,
            offered: list[Tool]) -> list[Message]:
    """What is sent: results of the last turns in full, older ones as their facts, and then
    the oldest turns left out until the rest fits the window with room for the tools and the
    answer. The question just asked is never cut."""
    turns = [
        turn if age < _FULL_TURNS else [_facts_only(m) for m in turn]
        for age, turn in zip(range(len(turns) - 1, -1, -1), turns, strict=True)
    ]
    start, end = Message("system", system), Message("user", question)
    if provider.provider == "local" or getattr(provider, "constrained", False):
        described = constrained.describe(offered)
    else:
        described = json.dumps([[t.name, t.description, t.schema] for t in offered])
    room = ((provider.context_tokens or UNKNOWN_WINDOW) - _ANSWER_ROOM - _size([start, end])
            - len(described) // _CHARS_A_TOKEN - len(PROMPT) // _CHARS_A_TOKEN)
    kept: list[Message] = []
    for turn in reversed(turns):
        room -= _size(turn)
        if room < 0:
            break
        kept = turn + kept
    return [start, *kept, end]


# --- the turn ----------------------------------------------------------------------------


class Turn:
    """Start one with `begin`. `events` carries (name, data) and then None; setting
    `cancel` stops it."""

    def __init__(self, conversation_id: str, question: str, provider: ChatProvider, hide: bool):
        self.conversation_id, self.question = conversation_id, question
        self.provider, self.hide = provider, hide
        self.events: queue.Queue = queue.Queue()
        self.cancel = cancel.Cancel()
        self.since = store.generation()
        self.memory = False

    def _emit(self, event: str, data: dict) -> None:
        if event in ("done", "error"):
            _release(self)  # before the last event: the next question may follow it at once
        self.events.put((event, data))

    def _work(self) -> None:
        conn = get_connection()
        try:
            self._answer(conn)
        except Exception:
            logger.exception("chat | a turn failed")
            why = "failed"
            self._emit("error", {"message": STOPPED[why], "can_retry": True})
        finally:
            store.unwatch(self.cancel)
            _release(self)
            conn.close()
            self.events.put(None)

    def _answer(self, conn: sqlite3.Connection) -> None:
        found = store.get(conn, self.conversation_id)
        if found is None:  # deleted, or the memory it was in forgotten, before this began
            why = self.cancel.reason if self.cancel.reason == "replaced" else "failed"
            self._emit("error", {"message": STOPPED[why], "can_retry": False})
            return
        conversation, messages = found
        turns = past_turns(messages[:-1])  # the last is this question
        names = Names(json.loads(conversation["amount_names"]))
        for row in messages:
            if row["role"] == "user":
                names.reserve(row["text"])
        earlier = [json.loads(m.content) for turn in turns for m in turn if m.role == "tool"]
        asked = [{"asked": row["text"]} for row in messages if row["role"] == "user"]

        said: list[str] = []  # since the last step
        added: list[Message] = []  # what the model did, rebuilt as it happens
        made: list[tuple[str, object, dict]] = []
        results: list[dict] = []
        steps: list[dict] = []
        done = None
        failure = None
        try:
            with cancel.scope(self.cancel):
                offered = [t for t in tools.chat_tools(conn) if t.name in OFFERED]
                sent = history(self.provider, system_prompt(conn, clock.today(), names.hide_text if self.hide else str), turns, self.question, offered)
                conn.rollback()  # no read is held while the model is asked
                provider = Hidden(self.provider, names) if self.hide else self.provider

                def run(name: str, arguments: dict) -> dict:
                    result = tools.run(conn, name, arguments, conversation_id=self.conversation_id)
                    conn.rollback()
                    return result

                events = run_turn(provider, sent, offered, run=run)
                step = None
                try:
                    for event in events:
                        if self.cancel.event.is_set():
                            break
                        if isinstance(event, TextDelta):
                            said.append(event.text)
                            self._emit("text", {"delta": event.text})
                        elif isinstance(event, ToolStarted):
                            if said:
                                self._emit("reset", {})
                                said = []
                            step = None
                            if event.call.name in OFFERED:
                                step = {"id": f"s{len(steps) + 1}",
                                        "label": shown.step_label(event.call.name, event.call.arguments)}
                                steps.append(step)
                                self._emit("step", {**step, "state": "started"})
                        elif isinstance(event, ToolFinished):
                            call = event.call
                            added += [Message("assistant", "", (call,)),
                                      Message("tool", compact_json(event.result), tool_call_id=call.id,
                                              tool_name=call.name)]
                            if not event.error:
                                results.append(event.result)
                                made.append((call.name, call.arguments, event.result))
                            if step:
                                if not event.error:
                                    step["label"] = shown.step_label(call.name, call.arguments, event.result)
                                step["failed"] = event.error
                                self._emit("step", {"id": step["id"], "label": step["label"],
                                                    "state": "failed" if event.error else "finished"})
                        elif isinstance(event, TurnDone):
                            done = event
                finally:
                    events.close()
        except LLMUnavailableError as e:
            logger.warning("chat | the model could not be reached: %s", e)
            failure = "unreachable"
        except LLMRequestRejected as e:
            logger.warning("chat | the model did not finish: %s", e)
            failure = "rejected"
        except ActionError:
            failure = "replaced"  # a restore holds the ledger
        except Exception:
            logger.exception("chat | a turn failed")
            failure = "failed"

        if self.cancel.event.is_set():
            done, failure = None, self.cancel.reason
        text = "".join(said)
        stopped = failure
        if done:
            stopped = None if done.stopped == "answered" else done.stopped
            text = done.text if stopped is None else text
            added = list(done.messages)
        else:
            # A step cut off before its result is not part of what the model did.
            for step in steps:
                step.setdefault("failed", True)
            if text:
                added.append(Message("assistant", text))
        if failure == "replaced":
            self._emit("error", {"message": STOPPED["replaced"], "can_retry": True})
            return

        figures = shown.money_figures(text, results + earlier + asked)
        stored = self._store(
            conn, text=text, turn=[asdict(m) for m in added], stopped=STOPPED[stopped] if stopped else None,
            shown={"figures": figures, "blocks": shown.blocks(made, figures),
                   "steps": [{"label": s["label"], "failed": s.get("failed", False)} for s in steps]},
            names=names.entries if self.hide else None,
        )
        if stored is None:
            why = "replaced" if self.since != store.generation() else "failed"
            self._emit("error", {"message": STOPPED[why], "can_retry": False})
        elif failure in ("unreachable", "rejected", "failed"):
            self._emit("error", {"message": STOPPED[failure], "can_retry": True})
        else:
            row, title = stored
            self._emit("done", {"message": message(row), "title": title})

    def _store(self, conn: sqlite3.Connection, **answer):
        # A short write is refused while a restore or a change of access has its turn.
        for _ in range(50):
            try:
                return store.add_answer(
                    conn, self.conversation_id, memory=self.memory, since=self.since, **answer)
            except store.Replaced:
                return None
            except ActionError:
                time.sleep(0.2)
        return None


def message(row: dict) -> dict:
    """A stored message as the screen gets it."""
    extra = json.loads(row["shown_json"] or "{}")
    return {
        "id": row["id"], "role": row["role"], "created_at": row["created_at"], "text": row["text"],
        "figures": extra.get("figures", []), "steps": extra.get("steps", []), "blocks": extra.get("blocks", []),
        "stopped": row["stopped"],
    }


def begin(
    conn: sqlite3.Connection, conversation_id: str, question: str, provider: ChatProvider, *, save: bool, hide: bool
) -> Turn:
    """Claim the conversation, store the question and start answering. Raises Busy,
    store.Replaced and ActionError (a restore has its turn)."""
    turn = Turn(conversation_id, question, provider, hide)
    _claim(turn)
    try:
        if not save:
            store.keep_off_disk(conn, conversation_id)
        turn.memory = store.in_memory(conversation_id)
        store.watch(turn.cancel)
        store.add_question(conn, conversation_id, question, memory=turn.memory, since=turn.since)
        threading.Thread(target=turn._work, name="fc-chat-turn", daemon=True).start()
    except BaseException:
        store.unwatch(turn.cancel)
        _release(turn)
        raise
    return turn
