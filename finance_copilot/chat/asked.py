"""The changes a conversation has asked for: which answer asked, what the model is told of
each one now, and what goes with a deleted conversation.

The engine, the permissions and the person's answer are changes/ (nothing here makes a
change). A tool result stored with a conversation says how things stood when it was
asked, and stays so; how they stand now is added after it.
"""
from __future__ import annotations

import json
import logging
import sqlite3

from finance_copilot import changes
from finance_copilot.actions import ActionError
from finance_copilot.changes import permissions, view
from finance_copilot.chat import store
from finance_copilot.chat.loop import compact_json
from finance_copilot.chat.types import Message, ToolCall
from finance_copilot.db.queries.annotations import waiting_ids
from finance_copilot.db.queries.app_settings import get_confidence_threshold

logger = logging.getLogger(__name__)

_STATUS = {"applied": "approved"}  # as the person would say it
_GONE = "There is no record of this change any more. Do not assume it was made."
_SORTS = ("set_category", "confirm_guess")
_STILL = ("Transactions of {} still wait to be checked. If the person is working through them, go on now, in this "
          "reply: look up what is left (search_payments, state guessed, then unsorted), then ask for the changes "
          "and ask about the rest. Do not only say what is left.")
_LEFT_OUT_NAMED = 40  # more would fill a small model's window, and it cannot be cut


def of_answer(row: dict) -> list[dict]:
    """The change blocks of a stored answer."""
    return [b for b in json.loads(row["shown_json"] or "{}").get("blocks", []) if b["kind"] == "change"]


def _worded(found: dict) -> str:
    """The stored sentence says a change was made. One that was not reads as a request."""
    made = found["status"] in ("applied", "undone")
    return found["summary"] if made else view.as_request(found["summary"])


def outcome(conn: sqlite3.Connection, change_id: str) -> dict:
    """How a change stands, as the model is told."""
    try:
        found = changes.outcome(conn, change_id, "chat")
    except ActionError:  # ended and forgotten, or gone with a restore
        return {"change_id": change_id, "status": "gone", "message": _GONE}
    told = {"change_id": change_id, "status": _STATUS.get(found["status"], found["status"]),
            "summary": _worded(found)}
    if found["reason"]:
        told["reason"] = found["reason"]
    # Only what names things: the group just made, to add to it.
    if ids := {k: v for k, v in (found["result"] or {}).items() if k.endswith(("_id", "_ids"))}:
        told["result"] = ids
    # Named, so that they are taken neither for changed nor for forgotten.
    for key, ids in (("left_out", found["left_out"]), ("unchanged", (found["result"] or {}).get("unchanged"))):
        if ids:
            told[key] = view.named(conn, ids[:_LEFT_OUT_NAMED])
            if (more := len(ids) - _LEFT_OUT_NAMED) > 0:
                told[f"{key}_more"] = more
    return told


def _still(conn: sqlite3.Connection, change_id: str) -> str | None:
    """After an approval that categorised: that the same months hold more to check."""
    months = [row[0] for row in conn.execute(
        "SELECT DISTINCT substr(t.txn_date, 1, 7) FROM change_log l JOIN change_sets s ON s.id = l.change_set_id "
        "JOIN transactions t ON t.id = l.transaction_id WHERE s.id = ? AND NOT l.followed "
        f"AND s.action IN ({', '.join('?' * len(_SORTS))}) ORDER BY 1", (change_id, *_SORTS))]
    bar = get_confidence_threshold(conn)
    left = [m for m in months if waiting_ids(conn, bar, [
        row[0] for row in conn.execute("SELECT id FROM transactions WHERE substr(txn_date, 1, 7) = ?", (m,))])]
    return _STILL.format(", ".join(left)) if left else None


def news(conn: sqlite3.Connection, said: list[Message]) -> list[Message]:
    """What to add after `said` for each change that no longer stands as the model was last
    told: a look at it and what it found. What was sent is never edited."""
    told: dict[str, tuple[str, int]] = {}  # by change id: the last status told, and how often
    for message in said:
        if message.role != "tool":
            continue
        try:
            found = json.loads(message.content)
            change_id, status = found["change_id"], found["status"]
        except (ValueError, KeyError, TypeError):
            continue
        if change_id:
            told[change_id] = _STATUS.get(status, status), told.get(change_id, ("", 0))[1] + 1

    calls, results = [], []
    for change_id, (last, times) in told.items():
        now = outcome(conn, change_id)
        # One forgotten after it was declined or undone says nothing new.
        if now["status"] == last or (now["status"] == "gone" and last not in ("waiting", "approved")):
            continue
        if now["status"] == "approved" and (still := _still(conn, change_id)):
            now["message"] = still
        call = ToolCall(f"told{times}_{change_id}"[:40], "get_change", {"change_id": change_id})
        calls.append(call)
        results.append(Message("tool", compact_json(now), tool_call_id=call.id, tool_name=call.name))
    return [Message("assistant", "", tuple(calls)), *results] if calls else []


def asked_for(conn: sqlite3.Connection, conversation_id: str) -> list[str]:
    return [row[0] for row in conn.execute(
        "SELECT id FROM change_sets WHERE status = 'pending' AND actor = 'chat' AND conversation_id = ?",
        (conversation_id,))]


def _decided(conn: sqlite3.Connection, blocks: list[dict]) -> list[str] | None:
    """How the changes of an answer that were asked for stand. None while one waits."""
    found = [outcome(conn, b["id"])["status"] for b in blocks if not b["at_once"]]
    return None if "waiting" in found else found


def _asked_last(messages: list[dict]) -> list[dict]:
    return of_answer(messages[-1]) if messages and messages[-1]["role"] == "assistant" else []


def to_go_on_from(conn: sqlite3.Connection, messages: list[dict]) -> str | None:
    """The change the conversation can be gone on from: the last of those it ends on, once
    all are decided and one is approved."""
    blocks = _asked_last(messages)
    return blocks[-1]["id"] if blocks and can_go_on_from(conn, messages, blocks[-1]["id"]) else None


def can_go_on_from(conn: sqlite3.Connection, messages: list[dict], change_id: str) -> bool:
    """Whether the conversation can be gone on: `change_id` is one it ends on, asked for
    here, every one of them is decided and one of them is approved."""
    blocks = _asked_last(messages)
    if not any(b["id"] == change_id and not b["at_once"] for b in blocks):
        return False
    return "approved" in (_decided(conn, blocks) or ())


def others_wait(conn: sqlite3.Connection, messages: list[dict], change_id: str) -> bool:
    """Whether `change_id` is one the conversation ends on and another of them still waits."""
    blocks = _asked_last(messages)
    return any(b["id"] == change_id for b in blocks) and _decided(
        conn, [b for b in blocks if b["id"] != change_id]) is None


def decline(conn: sqlite3.Connection, change_id: str) -> None:
    """Decline a change nobody will see. One already decided is left as it is."""
    try:
        changes.decide(conn, change_id, False)
    except ActionError:
        if any(w["id"] == change_id for w in changes.waiting(conn, origin="chat")):
            raise


def drop(conn: sqlite3.Connection, conversation_id: str | None = None) -> None:
    """What goes with a conversation, or with no id with all of them: its permissions, and
    what still waits there. Raises ActionError while a restore has its turn."""
    def of_it(found: str | None) -> bool:
        return found is not None and conversation_id in (None, found)

    for permission in permissions.listed(conn):
        if permission["origin"] == "chat" and of_it(permission["conversation_id"]):
            permissions.revoke(conn, permission["id"])
    for change in changes.waiting(conn, origin="chat"):
        if of_it(change["conversation_id"]):
            decline(conn, change["id"])


def drop_orphaned(conn: sqlite3.Connection) -> None:
    """Permissions of conversations that are gone: one that was never saved, after a
    restart, and one that a restored copy does not have."""
    for permission in permissions.listed(conn):
        conversation_id = permission["conversation_id"]
        if conversation_id and store.get(conn, conversation_id) is None:
            permissions.revoke(conn, permission["id"])
