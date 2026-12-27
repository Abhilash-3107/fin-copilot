"""Conversations, on disk or in memory, and what must not cross a restore or a delete-all.

With saving on a conversation lives in the ledger. With it off, one in-memory database of
this process holds the same two tables, so nothing of it reaches the disk; a conversation
saved before and continued then is copied there, and the copy is the one shown until it is
deleted.

`ledger_replaced` is called by a restore and a delete-all. It stops the turns that are
running and forgets the memory, and a turn that started before writes nothing.
"""
from __future__ import annotations

import json
import sqlite3
import threading
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import datetime, timezone

import ulid

from finance_copilot.changes.replacing import ledger_write
from finance_copilot.chat.cancel import Cancel
from finance_copilot.chat.greeting import is_greeting
from finance_copilot.db.connection import MIGRATIONS_DIR, write_transaction
from finance_copilot.db.queries.app_settings import _get

TITLE_LENGTH = 60
SAVE_KEY = "chat_save"
ONLY_ANSWERS_KEY = "chat_only_answers"


class Replaced(Exception):
    """The ledger was restored or emptied since the turn started."""


_lock = threading.RLock()  # over the memory database
_memory: sqlite3.Connection | None = None
_generation = 0
_running: set[Cancel] = set()


def _now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%fZ")


def _held() -> sqlite3.Connection:
    """The memory database. Call with `_lock` held."""
    global _memory
    if _memory is None:
        _memory = sqlite3.connect(":memory:", check_same_thread=False)
        _memory.row_factory = sqlite3.Row
        _memory.execute("PRAGMA foreign_keys=ON")
        _memory.executescript((MIGRATIONS_DIR / "054_chat.sql").read_text())
    return _memory


def generation() -> int:
    return _generation


def watch(cancel: Cancel) -> None:
    with _lock:
        _running.add(cancel)


def unwatch(cancel: Cancel) -> None:
    with _lock:
        _running.discard(cancel)


def ledger_replaced() -> None:
    global _generation, _memory
    with _lock:
        _generation += 1
        _memory = None
        running = list(_running)
    for cancel in running:
        cancel.set("replaced")


def saving(conn: sqlite3.Connection) -> bool:
    """Whether the person has conversations saved."""
    return _get(conn, SAVE_KEY) != "false"


def only_answers(conn: sqlite3.Connection) -> bool:
    """Whether the person has set Ask AI to change nothing."""
    return _get(conn, ONLY_ANSWERS_KEY) == "true"


def in_memory(conversation_id: str) -> bool:
    with _lock:
        return _held().execute("SELECT 1 FROM chat_conversations WHERE id = ?", (conversation_id,)).fetchone() is not None


@contextmanager
def _reading(conn: sqlite3.Connection, memory: bool) -> Iterator[sqlite3.Connection]:
    if not memory:
        yield conn
        return
    with _lock:
        yield _held()


@contextmanager
def _writing(conn: sqlite3.Connection, memory: bool, since: int | None = None) -> Iterator[sqlite3.Connection]:
    """One short write. `since` is the generation a turn started in: Replaced after it."""
    if memory:
        with _lock:
            if since is not None and since != _generation:
                raise Replaced
            held = _held()
            with held:
                yield held
        return
    with ledger_write():
        if since is not None and since != _generation:
            raise Replaced
        with write_transaction(conn):
            yield conn


def create(conn: sqlite3.Connection, mode: str, *, save: bool) -> str:
    conversation_id, now = f"conv_{ulid.ULID()}", _now()
    with _writing(conn, not save) as db:
        db.execute("INSERT INTO chat_conversations (id, mode, created_at, updated_at) VALUES (?, ?, ?, ?)",
                   (conversation_id, mode, now, now))
    return conversation_id


def listing(conn: sqlite3.Connection) -> list[dict]:
    """Newest first. A copy in memory stands for the one saved."""
    found: dict[str, dict] = {}
    for memory in (False, True):
        with _reading(conn, memory) as db:
            for row in db.execute("SELECT id, title, updated_at FROM chat_conversations"):
                found[row["id"]] = dict(row)
    return sorted(found.values(), key=lambda c: (c["updated_at"], c["id"]), reverse=True)


def get(conn: sqlite3.Connection, conversation_id: str) -> tuple[dict, list[dict]] | None:
    """(the conversation, its messages as stored, oldest first)."""
    with _reading(conn, in_memory(conversation_id)) as db:
        row = db.execute("SELECT * FROM chat_conversations WHERE id = ?", (conversation_id,)).fetchone()
        if row is None:
            return None
        messages = db.execute("SELECT * FROM chat_messages WHERE conversation_id = ? ORDER BY rowid",
                              (conversation_id,)).fetchall()
        return dict(row), [dict(m) for m in messages]


def set_mode(conn: sqlite3.Connection, conversation_id: str, mode: str) -> None:
    with _writing(conn, in_memory(conversation_id)) as db:
        db.execute("UPDATE chat_conversations SET mode = ? WHERE id = ?", (mode, conversation_id))


def delete(conn: sqlite3.Connection, conversation_id: str | None = None) -> int:
    """One conversation, or with no id all of them, wherever they are. How many went."""
    where, args = ("", ()) if conversation_id is None else (" WHERE id = ?", (conversation_id,))
    gone: set[str] = set()
    conn.execute("PRAGMA secure_delete = ON")  # the words are written over, not only let go
    # The disk first: with the ledger locked this raises, and nothing has been deleted.
    for memory in (False, True):
        with _writing(conn, memory) as db:
            gone.update(r[0] for r in db.execute(f"SELECT id FROM chat_conversations{where}", args))
            db.execute(f"DELETE FROM chat_conversations{where}", args)
    conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")  # nor kept in the write-ahead log
    return len(gone)


def keep_off_disk(conn: sqlite3.Connection, conversation_id: str) -> None:
    """Copy a saved conversation to memory, to be continued there."""
    # Held over the read too: a delete takes the disk's copy first and then waits here for
    # the memory's, so it cannot come between them and leave a copy behind.
    with _lock:
        if in_memory(conversation_id) or (found := get(conn, conversation_id)) is None:
            return
        conversation, messages = found
        with _writing(conn, True) as db:
            for table, rows in (("chat_conversations", [conversation]), ("chat_messages", messages)):
                for row in rows:
                    db.execute(f"INSERT INTO {table} ({', '.join(row)}) VALUES ({', '.join('?' * len(row))})",
                               list(row.values()))


def add_question(
    conn: sqlite3.Connection, conversation_id: str, text: str, *, memory: bool, since: int,
    noted: str | None = None,
) -> str:
    """`noted` is what was told to the model with the question (chat/turn.py), as JSON."""
    message_id, now = f"msg_{ulid.ULID()}", _now()
    title = " ".join(text.split())[:TITLE_LENGTH]
    with _writing(conn, memory, since) as db:
        # A conversation is named by its first real question, not by the greeting before it.
        found = db.execute("SELECT title FROM chat_conversations WHERE id = ?", (conversation_id,)).fetchone()
        if found and is_greeting(found["title"]) and not is_greeting(title) and all(
                is_greeting(r["text"]) for r in db.execute(
                    "SELECT text FROM chat_messages WHERE conversation_id = ? AND role = 'user'",
                    (conversation_id,))):
            db.execute("UPDATE chat_conversations SET title = ? WHERE id = ?", (title, conversation_id))
        db.execute("INSERT INTO chat_messages (id, conversation_id, role, text, turn_json, created_at) "
                   "VALUES (?, ?, 'user', ?, ?, ?)", (message_id, conversation_id, text, noted, now))
        db.execute("UPDATE chat_conversations SET updated_at = ?, title = CASE title WHEN '' THEN ? ELSE title END "
                   "WHERE id = ?", (now, title, conversation_id))
    return message_id


def set_noted(
    conn: sqlite3.Connection, message_id: str, noted: str | None, *, memory: bool, since: int,
) -> None:
    """Write again what was told with a question."""
    with _writing(conn, memory, since) as db:
        db.execute("UPDATE chat_messages SET turn_json = ? WHERE id = ?", (noted, message_id))


def add_answer(
    conn: sqlite3.Connection, conversation_id: str, *, text: str, turn: list, shown: dict, stopped: str | None,
    names: dict | None, memory: bool, since: int, replaces: list[str] = (), trace: str | None = None,
    noted: tuple[str, str | None] | None = None,
) -> tuple[dict, str] | None:
    """The answer in one write: (the stored message, the title). None when the
    conversation was deleted meanwhile. `replaces` are the answers it takes the place of,
    and `noted` is (the question's row, what was told with it) when it was asked again."""
    now = _now()
    row = {
        "id": f"msg_{ulid.ULID()}", "conversation_id": conversation_id, "role": "assistant", "text": text,
        "turn_json": json.dumps(turn, ensure_ascii=False), "shown_json": json.dumps(shown, ensure_ascii=False),
        "stopped": stopped, "trace_json": trace,
        "created_at": now,
    }
    with _writing(conn, memory, since) as db:
        found = db.execute("SELECT title FROM chat_conversations WHERE id = ?", (conversation_id,)).fetchone()
        if found is None:
            return None
        db.executemany("DELETE FROM chat_messages WHERE id = ?", [(i,) for i in replaces])
        if noted:
            db.execute("UPDATE chat_messages SET turn_json = ? WHERE id = ?", (noted[1], noted[0]))
        db.execute(f"INSERT INTO chat_messages ({', '.join(row)}) VALUES ({', '.join('?' * len(row))})",
                   list(row.values()))
        db.execute("UPDATE chat_conversations SET updated_at = ? WHERE id = ?", (now, conversation_id))
        if names is not None:
            db.execute("UPDATE chat_conversations SET amount_names = ? WHERE id = ?",
                       (json.dumps(names), conversation_id))
    return row, found["title"]
