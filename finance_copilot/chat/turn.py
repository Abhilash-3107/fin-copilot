"""One turn of a conversation, on its own thread and connection, told as events.

The question is stored before it is asked, and the answer in one write at the end, however
it ended. No write is open while the model is asked.
"""
from __future__ import annotations

import json
import logging
import queue
import re
import sqlite3
import threading
import time
from collections.abc import Callable
from dataclasses import asdict, replace

from finance_copilot import changes, clock
from finance_copilot.actions import ActionError
from finance_copilot.chat import asked as changed
from finance_copilot.chat import cancel, measure, prompt, shown, store, tools
from finance_copilot.chat.amounts import Hidden, Names
from finance_copilot.chat.fit import Fitted
from finance_copilot.chat.greeting import is_greeting
from finance_copilot.chat.loop import compact_json, run_turn
from finance_copilot.chat.providers import common
from finance_copilot.chat.types import (
    ChatProvider,
    Message,
    TextDelta,
    ToolCall,
    ToolFinished,
    ToolRefused,
    ToolStarted,
    TurnDone,
)
from finance_copilot.db.connection import get_connection
from finance_copilot.db.queries.app_settings import get_dev_mode
from finance_copilot.pipeline.llm import LLMRequestRejected, LLMUnavailableError
from finance_copilot.prompts import load

logger = logging.getLogger(__name__)

_STORE_WAIT_S = 10.0

STOPPED = {
    "stopped": "This answer was stopped before it was finished.",
    "replaced": "Your data was restored or deleted while this was being answered. Ask again.",
    "out_of_time": "This took too long, so it was stopped.",
    "too_many_steps": "I could not finish this answer.",
    "bad_tool_calls": "I could not finish this answer.",
    "unreachable": "The model could not be reached.",
    "rejected": "The model could not finish this answer.",
    "failed": "This answer could not be finished.",
}


_GREETED = load("chat_greeting")
_ONLY_ANSWERS = ('Not run: this conversation is set to "Only answers", so nothing was changed. If the '
                 'person wants the change, they can switch "Only answers" off in the app.')


class Busy(Exception):
    """Why no turn starts now. The message is for the person."""


_STOP_WAIT_S = 5.0  # for a stopped turn to end, before a new one is refused
_GRACE_S = 0.25  # for the server to notice that the last request was closed
# Whether the built-in model is being checked: set by check.py, which knows.
def _never() -> bool:
    return False


checking_locally: Callable[[], bool] = _never


_lock = threading.Lock()
_running: dict[str, Turn] = {}  # by conversation id


def _claim(turn: Turn) -> None:
    local = turn.provider.provider == "local"
    began = time.monotonic()
    while True:
        with _lock:
            if local and checking_locally():
                raise Busy("The built-in model is being checked. Try again when it finishes.")
            other = _running.get(turn.conversation_id)
            why = "This conversation is still answering."
            if other is None and local:
                other = next((t for t in _running.values() if t.provider.provider == "local"), None)
                why = "The built-in model is answering another question. Try again when it finishes."
            if other is None:
                _running[turn.conversation_id] = turn
                return
        if time.monotonic() - began > (_STOP_WAIT_S if other.cancel.event.is_set() else _GRACE_S):
            raise Busy(why)
        time.sleep(0.02)


def answering_locally() -> bool:
    with _lock:
        return any(t.provider.provider == "local" for t in _running.values())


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


class Mode:
    """Whether a turn may ask for changes, settled as its message is taken. The app's
    setting always holds, whatever a screen sends that has not heard of it. A mode sent with
    the message wins only over the conversation's own, chosen before there was a setting.
    "Only answers" chosen after that holds too."""

    def __init__(self, conn: sqlite3.Connection, conversation_id: str, sent: str | None = None):
        self.sent = sent
        self.setting, self.conversation = _chosen(conn, conversation_id)
        self.only_answers = self.setting or (sent == "answer" if sent else self.conversation)

    def holds_now(self, conn: sqlite3.Connection, conversation_id: str) -> bool:
        setting, conversation = _chosen(conn, conversation_id)
        if not self.sent:
            return setting or conversation
        return self.only_answers or setting or (conversation and not self.conversation)


def _chosen(conn: sqlite3.Connection, conversation_id: str) -> tuple[bool, bool]:
    """(the app's setting, the conversation's mode), each as whether it is "Only answers"."""
    found = store.get(conn, conversation_id)
    setting = store.only_answers(conn)
    conn.rollback()
    return setting, found is not None and found[0]["mode"] == "answer"


# --- history -----------------------------------------------------------------------------


def _stored(message: dict) -> Message:
    calls = tuple(
        ToolCall(**{**c, "arguments": common.carried(c["arguments"])})
        if isinstance(c.get("arguments"), dict) else ToolCall(**c)
        for c in message.get("tool_calls") or ())
    return Message(**{**message, "tool_calls": calls})


def _kept(rows: list[dict], *, asking: bool = False) -> list[tuple[dict, str, list[Message]]]:
    """Each question the model did something about, as (what was told with it, the question,
    what the model did). With `asking` the last one, not yet answered, is kept too."""
    turns: list[tuple[dict, str, list[Message]]] = []
    for row in rows:
        if row["role"] == "user":
            turns.append((common.loads(row["turn_json"] or "{}"), row["text"], []))
        elif turns:
            turns[-1][2].extend(_stored(m) for m in common.loads(row["turn_json"] or "[]"))
    # A question nothing came back for is left out: two in a row, some models' templates refuse.
    return [turn for n, turn in enumerate(turns) if turn[2] or (asking and n == len(turns) - 1)]


def past_turns(
    rows: list[dict], hide: Callable[[str], str] = str, *, asking: bool = False,
) -> tuple[dict | None, list[list[Message]], list[str]]:
    """(what the conversation started with, each turn as it is sent, each question as it is
    written if the turns before it are cut away). A turn is what was told of earlier
    changes, the question with what had changed in front of it, and what the model did. The
    other writing of a question says all that had changed since the start. The start is None
    for a conversation from before it was kept."""
    start = before = None
    turns, alone = [], []
    for noted, question, done in _kept(rows, asking=asking):
        note = ""
        if facts := noted.get("facts"):
            if start is None:
                start, before = facts, {**facts, "answers_only": False}
            note, before = prompt.note(before, facts, hide), facts
        told = [_stored(m) for m in noted.get("told", ())]
        turns.append([*told, Message("user", note + question), *done])
        since = prompt.note({**start, "answers_only": False}, before, hide) if start else ""
        alone.append(since + question)
    return start, turns, alone


def history(system: str, turns: list[list[Message]], question: str | None = None) -> list[Message]:
    """The conversation so far, every result in full: what the window holds of it is seen to
    at each call (fit.py). With no question it is gone on with."""
    said: list[Message] = []
    for message_ in (m for turn in turns for m in turn):
        before = said[-1] if said else None
        # An answer cut off and then asked again: some models' templates take no two in a row.
        if before and before.role == message_.role == "assistant" and not before.tool_calls:
            said[-1] = replace(message_, content="\n".join(filter(None, (before.content, message_.content))))
        else:
            said.append(message_)
    if question is not None:
        return [Message("system", system), *said, Message("user", question)]
    while said and said[-1].role == "assistant" and not said[-1].tool_calls:
        said.pop()  # words cut off after the change: some models take no answer to go on from
    return [Message("system", system), *said]


def _noting(
    conn: sqlite3.Connection, conversation_id: str, question: str, mode: Mode, asked_before: str | None = None,
) -> str | None:
    """What a question is stored with: the ledger's facts when they differ from the last
    told, and how earlier changes stand when that does. `asked_before` is the question's row
    when it is asked again, and only what came before it counts."""
    found = store.get(conn, conversation_id)
    if found is None:
        return None
    _, rows = found
    if asked_before is not None:
        rows = rows[:next(n for n, row in enumerate(rows) if row["id"] == asked_before)]
    if not any(row["role"] == "user" for row in rows) and is_greeting(question):
        return None  # nothing of the ledger goes with a greeting: the next question starts it
    kept = _kept(rows)
    last = next((noted["facts"] for noted, _, _ in reversed(kept) if noted.get("facts")), None)
    now = prompt.facts(conn, clock.today(), answers_only=mode.only_answers)
    noted = {}
    if now != last:
        noted["facts"] = now
    said = [m for turn in past_turns(rows)[1] for m in turn]
    if told := changed.news(conn, said):
        noted["told"] = [asdict(m) for m in told]
    conn.rollback()
    return json.dumps(noted, ensure_ascii=False) if noted else None


def _as_sent(added: list[Message]) -> list[Message]:
    """A turn that was stopped or failed, as it is kept: each reply one message with its
    words and the calls that ran, as it was sent back to the model. A call with no result
    is dropped, since a history with one would not be answered."""
    kept = []
    for i, message in enumerate(added):
        if message.tool_calls:
            answered = set()
            for result in added[i + 1:]:
                if result.role != "tool":
                    break
                answered.add(result.tool_call_id)
            message = replace(message, tool_calls=tuple(c for c in message.tool_calls if c.id in answered))
            if not message.tool_calls and not message.content:
                continue
        kept.append(message)
    return kept


def _not_asked(count: int, some_were: bool) -> str:
    more = "more " if some_were else ""
    if count == 1:
        return f"1 {more}change was not asked for. Ask again for it."
    return f"{count} {more}changes were not asked for. Ask again for them."


# --- the turn ----------------------------------------------------------------------------


class Turn:
    """Start one with `begin`. `events` carries (name, data) and then None; setting
    `cancel` stops it."""

    def __init__(self, conversation_id: str, question: str | None, provider: ChatProvider, hide: bool):
        self.conversation_id, self.question = conversation_id, question
        self.provider, self.hide = provider, hide
        self.events: queue.Queue = queue.Queue()
        self.cancel = cancel.Cancel()
        self.since = store.generation()
        self.memory = False
        self.mode: Mode | None = None  # set as the message is taken
        self.replaces: list[str] = []  # the answer being asked for again
        # What the question is told when asked again, written with the new answer.
        self.noted: tuple[str, str | None] | None = None
        self.keeps_old = False  # the answer replaced is whole, and stays unless this one is
        self.trace: measure.Trace | None = None  # what the answer used, in developer mode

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
        messages = [m for m in messages if m["id"] not in self.replaces]
        if self.noted:
            messages = [{**m, "turn_json": self.noted[1]} if m["id"] == self.noted[0] else m for m in messages]
        allowed = tools.READS if self.mode.only_answers else tools.NAMES
        names = Names(json.loads(conversation["amount_names"]))
        for row in messages:
            if row["role"] == "user":
                names.reserve(row["text"])
        asked = [{"asked": row["text"]} for row in messages if row["role"] == "user"]

        said: list[str] = []  # since the last step
        added_before: list[Message] = []  # of earlier changes, told as this answer began
        added: list[Message] = []  # what the model did, filled by the loop as it happens
        not_asked = 0  # changes the model wanted that were not run
        made: list[tuple[str, object, dict]] = []
        results: list[dict] = []
        questions: list[str] = []  # the transactions the person is asked about
        steps: list[dict] = []
        done = None
        failure = None
        try:
            with cancel.scope(self.cancel):
                hide = names.hide_text if self.hide else str
                asking = self.question is not None
                start, turns, alone = past_turns(messages, hide, asking=asking)
                greeted = asking and len(asked) == 1 and is_greeting(self.question)
                offered = [] if greeted else [
                    replace(t, allowed=t.name in allowed) for t in tools.chat_tools(conn)]
                system = _GREETED if greeted else prompt.system_text(
                    start or prompt.facts(conn, clock.today()), hide)
                if asking:
                    *told, question = turns[-1]
                    sent = history(system, [*turns[:-1], told], question.content)
                else:
                    # Gone on with: what became of the change is added at the end.
                    sent = history(system, turns)
                    added_before = changed.news(conn, sent)
                    sent += added_before
                earlier = [json.loads(m.content) for m in sent if m.role == "tool"]
                # What waits from the answers before the person wrote again.
                before = changed.asked_for(conn, self.conversation_id) if asking else []
                conn.rollback()  # no read is held while the model is asked
                # Cut to the window as it is sent: after the names are in.
                provider = Fitted(
                    measure.Measured(self.provider, self.trace) if self.trace else self.provider, alone)
                if self.hide and not greeted:  # a greeting has nothing to hide
                    provider = Hidden(provider, names)

                def run(name: str, arguments: dict) -> dict:
                    # "Only answers" holds from the moment it is chosen, mid-turn too.
                    if name in tools.CHANGES + tools.ASKS and self.mode.holds_now(conn, self.conversation_id):
                        raise ActionError("invalid_input", _ONLY_ANSWERS)
                    result = tools.run(conn, name, arguments, conversation_id=self.conversation_id,
                                       only=allowed, asked=questions)
                    conn.rollback()
                    if before and name in tools.CHANGES and result["status"] == "waiting":
                        changes.replace_earlier(conn, result["change_id"], before)
                    return result

                events = run_turn(provider, sent, offered, run=run, end_on_waiting=True,
                                  not_allowed=_ONLY_ANSWERS, added=added, changes=tools.CHANGES)
                step = None
                try:
                    for event in events:
                        if self.trace:
                            self.trace.saw(event)
                        # What a tool has done is kept, stopped or not: it is done.
                        if self.cancel.event.is_set() and not isinstance(event, ToolFinished):
                            break
                        if isinstance(event, TextDelta):
                            said.append(event.text)
                            self._emit("text", {"delta": event.text})
                        elif isinstance(event, ToolStarted):
                            if said:
                                self._emit("reset", {})
                                said = []
                            step = None
                            if event.call.name in allowed and not event.call.refused:
                                step = {"id": f"s{len(steps) + 1}",
                                        "label": shown.step_label(event.call.name, event.call.arguments)}
                                steps.append(step)
                                self._emit("step", {**step, "state": "started"})
                        elif isinstance(event, ToolFinished):
                            call = event.call
                            if not event.error:
                                results.append(event.result)
                                made.append((call.name, call.arguments, event.result))
                            if step:
                                if not event.error:
                                    step["label"] = shown.step_label(call.name, call.arguments, event.result)
                                step["failed"] = event.error
                                self._emit("step", {"id": step["id"], "label": step["label"],
                                                    "state": "failed" if event.error else "finished"})
                        elif isinstance(event, ToolRefused):
                            not_asked += event.call.name in tools.CHANGES
                        elif isinstance(event, TurnDone):
                            done = event
                finally:
                    events.close()
        except LLMUnavailableError as e:
            if not self.cancel.event.is_set():  # else it is the stop itself
                logger.warning("chat | the model could not be reached (%s)", _kind(e))
            failure = "unreachable"
        except LLMRequestRejected as e:
            if not self.cancel.event.is_set():  # else it is the stop itself
                logger.warning("chat | the model did not finish (%s)", _kind(e))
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
            stopped = None if done.stopped in ("answered", "waiting") else done.stopped
            # Beside a change that waits the screen has its own words, and words beside calls
            # refused at the limit on rounds lead up to what did not happen.
            text = "" if done.stopped in ("waiting", "too_many_steps") else done.text if stopped is None else text
            added = list(done.messages)
            # Said by the app where the turn ends on them: the model is not asked again. At
            # the limit on rounds its calls are dropped whole, and the note says the rest.
            if not_asked and done.stopped not in ("answered", "too_many_steps"):
                text = "\n\n".join(filter(None, (text, _not_asked(not_asked, any(
                    name in tools.CHANGES for name, _, _ in made)))))
        else:
            # A step cut off before its result is not part of what the model did.
            for step in steps:
                step.setdefault("failed", True)
            added = _as_sent(added)
            if text and not (added and added[-1].role == "assistant" and added[-1].content):
                added.append(Message("assistant", text))
        if done and done.stopped == "answered" and not questions:
            added = self._ask_what_is_left(conn, made, added_before, added, questions)
        if failure == "replaced":
            self._emit("error", {"message": STOPPED["replaced"], "can_retry": True})
            return

        # An answer asked again is let go only for a whole one: a turn that was stopped or
        # failed leaves it as it was. A change asked for is never left unseen.
        if self.keeps_old and stopped and not any(
                b["kind"] == "change" for b in shown.blocks(made, [])):
            there = store.get(conn, self.conversation_id) is not None
            conn.rollback()
            self._emit("error", {"message": STOPPED[stopped], "can_retry": there, "kept": there})
            return
        figures = shown.money_figures(text, results + earlier + asked)
        added = [*added_before, *added]
        stored = self._store(
            conn, text=text, turn=[asdict(m) for m in added], stopped=STOPPED[stopped] if stopped else None,
            shown={"figures": figures, "blocks": shown.blocks(made, figures, text, questions),
                   "steps": [{"label": s["label"], "failed": s.get("failed", False)} for s in steps]},
            names=names.entries if self.hide else None, trace=self.trace and self.trace.dump(),
        )
        if stored is None:
            # Nobody would see what this turn asked for.
            for block in shown.blocks(made, figures):
                if block["kind"] == "change" and not block["at_once"]:
                    changed.decline(conn, block["id"])
            why = "replaced" if self.since != store.generation() else "failed"
            self._emit("error", {"message": STOPPED[why], "can_retry": False})
        elif failure in ("unreachable", "rejected", "failed"):
            trace = measure.kept(stored[0], get_dev_mode(conn))
            self._emit("error", {"message": STOPPED[failure], "can_retry": True, **trace})
        else:
            row, title = stored
            self._emit("done", {"message": {**message(row), **measure.kept(row, get_dev_mode(conn))}, "title": title})

    def _ask_what_is_left(
        self, conn: sqlite3.Connection, made: list[tuple[str, object, dict]], told: list[Message],
        added: list[Message], questions: list[str],
    ) -> list[Message]:
        """An answer that looked at what waits to be checked, or that follows an approval
        which left some of a month, comes with the form to check it: whether it opens is not
        left to the model. Fills `questions`, and gives `added` with the asking in it, so
        that the model knows."""
        if any(name in tools.CHANGES for name, _, _ in made):
            return added  # the screen goes on from the change, and this is seen to then
        try:
            if self.mode.holds_now(conn, self.conversation_id):
                return added
            left = next((ids for name, arguments, result in reversed(made)
                         if (ids := tools.left_to_check(conn, name, arguments, result))), [])
            if not left:
                changed_now = [json.loads(m.content) for m in told if m.role == "tool"]
                left = tools.month_left(conn, sorted({
                    month for one in changed_now if one["status"] == "approved"
                    for month in changed.left_after(conn, one["change_id"])}))
            if not left:
                return added
            call = ToolCall(f"left_{len(added)}_{left[0]}"[:40], tools.ASKS[0], {"transaction_ids": left[:100]})
            result = tools.run(conn, call.name, call.arguments, conversation_id=self.conversation_id, asked=questions)
        except ActionError:  # none waits any more, or a restore has its turn
            return added
        finally:
            conn.rollback()
        asking = [Message("assistant", "", (call,)),
                  Message("tool", compact_json(result), tool_call_id=call.id, tool_name=call.name)]
        return [*added[:-1], *asking, *added[-1:]]

    def _store(self, conn: sqlite3.Connection, **answer):
        # A short write is refused while a restore or a change of access has its turn, and
        # waits for another program's lock only so long.
        deadline = time.monotonic() + _STORE_WAIT_S
        while True:
            try:
                if not self.memory and not store.saving(conn):  # turned off meanwhile
                    store.keep_off_disk(conn, self.conversation_id)
                    self.memory = True
                return store.add_answer(conn, self.conversation_id, memory=self.memory, since=self.since,
                                        replaces=self.replaces, noted=self.noted, **answer)
            except store.Replaced:
                return None
            except (ActionError, sqlite3.OperationalError):
                if time.monotonic() >= deadline:
                    logger.warning("chat | an answer could not be saved")
                    return None
                time.sleep(0.2)


def _kind(error: Exception) -> str:
    """What may be logged of a provider's error: its own words can quote what was sent."""
    status = re.search(r"HTTP \d{3}", str(error))
    return ", ".join(filter(None, (type(error).__name__, status and status[0])))


def message(row: dict) -> dict:
    """A stored message as the screen gets it."""
    extra = json.loads(row["shown_json"] or "{}")
    return {
        "id": row["id"], "role": row["role"], "created_at": row["created_at"], "text": row["text"],
        "figures": extra.get("figures", []), "steps": extra.get("steps", []), "blocks": extra.get("blocks", []),
        "stopped": row["stopped"],
    }


def running(conversation_id: str) -> bool:
    with _lock:
        return conversation_id in _running


def _keep_start(conn: sqlite3.Connection, turn: Turn) -> None:
    """A conversation from before the start was kept, gone on with: what it is told now is
    what it is told from here on."""
    found = store.get(conn, turn.conversation_id)
    rows = [row for row in found[1] if row["role"] == "user"] if found else []
    noted = [common.loads(row["turn_json"] or "{}") for row in rows]
    if not rows or any(one.get("facts") for one in noted):
        return
    last = {**noted[-1], "facts": prompt.facts(conn, clock.today())}
    conn.rollback()
    store.set_noted(conn, rows[-1]["id"], json.dumps(last, ensure_ascii=False), memory=turn.memory,
                    since=turn.since)


def _ask_again(conn: sqlite3.Connection, turn: Turn) -> None:
    found = store.get(conn, turn.conversation_id)
    messages = found[1] if found else []
    questions = [n for n, m in enumerate(messages) if m["role"] == "user"]
    if not questions:
        raise Busy("There is no question to ask again.")
    answers = messages[questions[-1] + 1:]
    if answers and not answers[-1]["stopped"]:
        # A whole answer: asked afresh, unless it made or asked for a change.
        if any(changed.of_answer(m) for m in answers):
            raise Busy("That answer holds a change, so it is not asked for again.")
        turn.keeps_old = True
    # An answer that holds a change is kept, with what came before it: asking the question
    # again would ask for the change again. The turn goes on from it instead.
    kept = max((n for n, m in enumerate(answers) if changed.of_answer(m)), default=-1)
    if any(changed.outcome(conn, block["id"])["status"] == "waiting"
           for answer in answers[:kept + 1] for block in changed.of_answer(answer)):
        raise Busy("Answer the change above first, then try again.")
    turn.question = None if kept >= 0 else messages[questions[-1]]["text"]
    turn.replaces = [m["id"] for m in answers[kept + 1:]]
    if kept < 0:  # asked again as of now: the ledger, the mode and earlier changes may have moved
        asked = messages[questions[-1]]
        turn.noted = asked["id"], _noting(conn, turn.conversation_id, asked["text"], turn.mode, asked["id"])


def begin(
    conn: sqlite3.Connection, conversation_id: str, question: str | None, provider: ChatProvider, *, save: bool,
    hide: bool, after: str | None = None, mode: str | None = None,
) -> Turn:
    """Claim the conversation, store the question and start answering. With `after`, a
    change approved, it goes on from that change. With neither the last question is asked
    again, and its answer replaced: a failed or stopped one, or a whole one with no change. Raises Busy, store.Replaced,
    ActionError (a restore has its turn) and sqlite3.OperationalError."""
    turn = Turn(conversation_id, question, provider, hide)
    _claim(turn)
    try:
        if get_dev_mode(conn):  # once: a switch made while it answers counts from the next
            turn.trace = measure.Trace(hidden=hide)
        if not save:
            store.keep_off_disk(conn, conversation_id)
        turn.memory = store.in_memory(conversation_id)
        store.watch(turn.cancel)
        turn.mode = Mode(conn, conversation_id, mode)
        if after is not None:
            found = store.get(conn, conversation_id)
            messages = found[1] if found else []
            if changed.others_wait(conn, messages, after):
                raise Busy("Decide the other changes too, then I will go on.")
            if not changed.can_go_on_from(conn, messages, after):
                raise Busy("There is nothing to go on with there.")
            _keep_start(conn, turn)
        elif question is None:
            _ask_again(conn, turn)
            if turn.question is None:
                _keep_start(conn, turn)
        else:
            store.add_question(conn, conversation_id, question, memory=turn.memory, since=turn.since,
                               noted=_noting(conn, conversation_id, question, turn.mode))
        threading.Thread(target=turn._work, name="fc-chat-turn", daemon=True).start()
    except BaseException:
        store.unwatch(turn.cancel)
        _release(turn)
        raise
    return turn
