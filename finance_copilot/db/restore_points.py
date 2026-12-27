"""Restore points: complete copies of the ledger, taken just before an action that
the ledger itself cannot reverse.

`create_restore_point` is the one entry point. Call it inside the action's own write
transaction, after its checks and before its first write: the copy (the last committed
state) is then exactly what the action is about to change, and nothing else can write
in between. It raises
RestorePointError when the copy cannot be saved; let that propagate and the action
does not run (the API answers 409 with the reason, api/errors.py).

A point is one file, restore-points/<UTC time>.db next to the ledger. What it was
taken for travels inside it, in a small `restore_point` table, so a file is never
separated from its description; `forget_marker` drops that table once the file has
become the live ledger. A copy never holds the model's API key, nothing that says who may
connect or what they may do without asking, and no change that was not made.

Points share the ledger's disk: they undo a wrong action, not a lost disk.
"""
from __future__ import annotations

import logging
import os
import re
import sqlite3
import threading
from collections.abc import Collection
from contextlib import closing
from datetime import datetime, timedelta, timezone
from pathlib import Path

from finance_copilot import app_version
from finance_copilot.config import settings

logger = logging.getLogger(__name__)

FOLDER = "restore-points"
KEEP_LAST = 10
KEEP_DAYS = 30
KEEP_AT_LEAST = 3

_ID_FORMAT = "%Y%m%d-%H%M%S-%f"
_ID_RE = re.compile(r"\d{8}-\d{6}-\d{6}")
_PARTIAL = ".partial"
# A backup being restored is held next to the ledger under this name. A restore that
# is killed leaves it, with whatever SQLite put beside it: a full copy of a ledger.
UPLOAD_PREFIX = "restore-upload-"
# Present next to the ledger while a delete of everything still has traces to clear. Empty.
CLEANUP_MARKER = "cleanup-pending"
# Startup waits this long, not the usual five seconds, for a program that has the ledger open.
_CLEANUP_WAIT_MS = 500
# What versions before restore points saved next to the ledger, API key included.
_OLD_COPY_RE = re.compile(r"pre-restore-\d{8}-\d{6}\.db(-wal|-shm|-journal)?")
_lock = threading.Lock()

# Who may connect (assistant/access.py writes these) and the API key. Like the permissions,
# they are the running install's and never come from a copy: an old one must not bring back
# access that was taken away.
ACCESS_KEYS = ("assistant_mode", "assistant_token_hash")
# And the chat's: which hosts the person agreed to send questions to, whether amounts are
# hidden from them and whether conversations are saved (chat/check.py). A copy must not turn
# sending amounts, or writing to disk, back on.
LOCAL_KEYS = (*ACCESS_KEYS, "chat_consent", "chat_hide_amounts", "chat_save", "chat_only_answers")
SECRET_KEYS = ("llm_api_key", *LOCAL_KEYS)


def strip_copy(copy: sqlite3.Connection, keys: Collection[str] = SECRET_KEYS) -> None:
    """Take out of a copy what only the live ledger may hold: the settings in `keys`, the
    permissions and the changes that were not made. An older copy may lack the tables. The caller
    commits."""
    tables = {r[0] for r in copy.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
    copy.execute(f"DELETE FROM app_settings WHERE key IN ({','.join('?' * len(keys))})", list(keys))
    if "assistant_permissions" in tables:
        copy.execute("DELETE FROM assistant_permissions")
    if "change_sets" in tables:
        # Only what happened: what waits must not be asked again, and a change being made
        # as the copy is taken would read there as one that never finished.
        unmade = "status NOT IN ('applied', 'reverted')"
        copy.execute(f"DELETE FROM change_log WHERE change_set_id IN (SELECT id FROM change_sets WHERE {unmade})")
        copy.execute(f"DELETE FROM change_sets WHERE {unmade}")


class RestorePointError(Exception):
    """No restore point could be saved, so the action it was for must not run. The
    message is written for the person."""


def _now() -> datetime:
    return datetime.now(timezone.utc)


def folder() -> Path:
    return Path(settings.db_path).resolve().parent / FOLDER


def write_copy(conn: sqlite3.Connection, path: str | Path) -> None:
    """Copy the ledger `conn` is on into the (empty) file at `path`, without what
    `strip_copy` takes out:
    as last committed for a ledger in a file, and as `conn` sees it for one in memory.

    For a file, SQLite's online backup is consistent while other connections write. It cannot read
    through a connection that holds the write lock (it reports busy, and Python retries
    for ever), so it reads through one of its own. The key must not travel with a copy,
    and VACUUM keeps it from lingering on a free page. The copy is left in plain journal
    mode, so it is one file with no -wal or -shm beside it."""
    ledger = next(r[2] for r in conn.execute("PRAGMA database_list") if r[1] == "main")
    if ledger:
        with closing(sqlite3.connect(ledger)) as source, closing(sqlite3.connect(path)) as copy:
            source.backup(copy)
    else:
        # A ledger in memory (tests) has no second way in, so this one writes out its
        # pages, vector tables and all. Nothing is committed: the caller may be in the
        # middle of a change.
        if hasattr(conn, "serialize"):
            Path(path).write_bytes(conn.serialize())
        else:  # Python 3.10: the same without the vector tables, which cannot be read out as SQL
            lines = (x for x in conn.iterdump() if "vec_items" not in x and "sqlite_sequence" not in x)
            with closing(sqlite3.connect(path)) as copy:
                copy.executescript("\n".join(lines))
    with closing(sqlite3.connect(path)) as copy:
        copy.execute("PRAGMA journal_mode=DELETE")
        strip_copy(copy)
        copy.commit()
        copy.execute("VACUUM")


def create_restore_point(
    conn: sqlite3.Connection, *, reason: str, label: str, keep: Collection[str] = (),
    change_id: str | None = None,
) -> dict:
    """Save the ledger `conn` is on, as last committed, and return the point (see list_restore_points).

    `reason` is a short code for the action ("delete_statement"), `label` the words a
    person reads ("Before deleting Kotak ··4321 - Oct 2026"). `change_id` is the change the point
    is saved for, when it is one. `keep` names points the clean-up
    afterwards must not remove (the one about to be restored)."""
    with _lock:
        partial = None
        try:
            folder().mkdir(parents=True, exist_ok=True, mode=0o700)
            when = _now()
            while (path := folder() / f"{when.strftime(_ID_FORMAT)}.db").exists():
                when += timedelta(microseconds=1)
            partial = path.with_suffix(_PARTIAL)
            # Owner only from the first byte, like every file that holds statements.
            os.close(os.open(partial, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600))
            write_copy(conn, partial)
            with closing(sqlite3.connect(partial)) as copy:
                _write_marker(copy, when, reason, label, change_id)
            # Only a finished copy gets the name that makes it a restore point.
            os.replace(partial, path)
            point = _read(path)
        except (OSError, sqlite3.Error) as e:
            logger.exception("could not save a restore point | reason=%s", reason)
            if partial is not None:
                _remove(partial)
            raise RestorePointError(
                f"No restore point could be saved, so nothing was changed ({getattr(e, 'strerror', None) or e}). "
                "Check that the disk has free space, then try again."
            ) from e
        _prune(keep)
    return point


def _write_marker(
    copy: sqlite3.Connection, when: datetime, reason: str, label: str, change_id: str | None
) -> None:
    copy.execute(
        "CREATE TABLE restore_point (created_at TEXT, reason TEXT, label TEXT, app_version TEXT, "
        "statements INTEGER, payments INTEGER, change_id TEXT)"
    )
    copy.execute(
        "INSERT INTO restore_point VALUES (?, ?, ?, ?, "
        "(SELECT COUNT(*) FROM statements), (SELECT COUNT(*) FROM transactions), ?)",
        (when.strftime("%Y-%m-%d %H:%M:%S"), reason, label, app_version(), change_id),
    )
    copy.commit()


def forget_marker(conn: sqlite3.Connection) -> None:
    """A restored point is the live ledger now, not a restore point. Caller commits."""
    conn.execute("DROP TABLE IF EXISTS restore_point")


def _read(path: Path) -> dict:
    with closing(sqlite3.connect(f"{path.as_uri()}?mode=ro", uri=True)) as conn:
        conn.row_factory = sqlite3.Row
        marker = dict(conn.execute("SELECT * FROM restore_point").fetchone())
    return {"id": path.stem, **marker, "size_bytes": path.stat().st_size}


def _paths() -> list[Path]:
    """Every point's file, newest first. Any other file in the folder is not ours."""
    if not folder().is_dir():
        return []
    return sorted((p for p in folder().glob("*.db") if _ID_RE.fullmatch(p.stem)), reverse=True)


def list_restore_points() -> list[dict]:
    """The saved points, newest first: {id, created_at (UTC), reason, label, app_version,
    statements, payments, size_bytes}. A file that cannot be read is left out."""
    points = []
    for path in _paths():
        try:
            points.append(_read(path))
        except (OSError, sqlite3.Error, TypeError):
            logger.warning("skipping an unreadable restore point | %s", path.name)
    return points


def restore_point_path(point_id: str) -> Path | None:
    """The file of a point, None when there is no such point."""
    path = folder() / f"{point_id}.db"
    return path if _ID_RE.fullmatch(point_id) and path.is_file() else None


_MADE = "SELECT id, status FROM change_sets WHERE status IN ('applied', 'reverted')"


def changes_lost(conn: sqlite3.Connection, path: Path) -> int | None:
    """How many of the person's changes going back to the point at `path` would take away
    from the ledger `conn` is on: those made since, and those undone since, which would be
    made again. The change the point was saved for is not one of them. None when it cannot
    be known: the copy is from before changes were kept, or the ledger's list was cleared
    since. A cleared list shows by a change it should hold and does not, so with none to
    look for there is no telling. The copy is only read."""
    with closing(sqlite3.connect(f"{path.as_uri()}?mode=ro", uri=True)) as copy:
        copy.row_factory = sqlite3.Row
        if copy.execute("SELECT 1 FROM sqlite_master WHERE name = 'change_sets'").fetchone() is None:
            return None
        then = {r["id"]: r["status"] for r in copy.execute(_MADE)}
        saved_for = dict(copy.execute("SELECT * FROM restore_point").fetchone()).get("change_id")
    now = {r[0]: r[1] for r in conn.execute(_MADE)}
    held = then.keys() | ({saved_for} if saved_for else set())
    if not held or held - now.keys():
        return None
    return sum(
        1 for change_id, status in now.items()
        if change_id != saved_for and status != then.get(change_id)
        and "applied" in (status, then.get(change_id))
    )


def prune_restore_points() -> None:
    """Drop the points past the limits and anything a crash left half written."""
    with _lock:
        _prune()


def delete_saved_copies() -> list[str]:
    """Remove every restore point, every pre-restore-<timestamp>.db an older version
    left next to the ledger and every upload a killed restore left there, for good.
    Files the app did not write stay. Returns the names of the copies that could not
    be removed."""
    with _lock:
        copies = _paths()
        if folder().is_dir():
            copies += folder().glob(f"*{_PARTIAL}*")
        copies += (p for p in folder().parent.iterdir() if _OLD_COPY_RE.fullmatch(p.name))
        copies += folder().parent.glob(f"{UPLOAD_PREFIX}*")
        for path in copies:
            _remove(path)
        return sorted(p.name for p in copies if p.exists())


# The names a restore gives its working copies (api/routes/data.py), sidecars included.
_UPLOAD = re.compile(rf"{UPLOAD_PREFIX}[a-z0-9_]+\.db(-wal|-shm|-journal)?")


def remove_left_uploads() -> None:
    """Remove the copies of a ledger that a restore cut off by a crash left in the data
    folder. Nothing while a restore runs: they are its own."""
    from finance_copilot.actions.errors import ActionError
    from finance_copilot.changes.replacing import one_replacement_at_a_time

    try:
        with one_replacement_at_a_time():
            for path in folder().parent.glob(f"{UPLOAD_PREFIX}*"):
                if _UPLOAD.fullmatch(path.name):
                    try:
                        path.unlink(missing_ok=True)
                    except OSError:
                        logger.warning("could not remove %s, left by a restore", path.name, exc_info=True)
    except ActionError:
        pass  # the turn is taken


def clear_traces(conn: sqlite3.Connection) -> bool:
    """Rebuild the ledger file and empty its write-ahead log, so that nothing deleted can
    still be read from either. False when another connection is in the way."""
    try:
        conn.execute("VACUUM")
        busy = conn.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()[0]
    except sqlite3.Error:
        logger.warning("deleted data could not be cleared from the ledger file", exc_info=True)
        return False
    if busy:
        logger.warning("the write-ahead log is in use and still holds deleted data")
    return not busy


def note_pending_cleanup(pending: bool) -> None:
    """Leave, or take away, the note that makes the next start clear the traces."""
    marker = folder().parent / CLEANUP_MARKER
    try:
        if pending:
            marker.touch()
        else:
            marker.unlink(missing_ok=True)
    except OSError:
        logger.warning("the note about clearing deleted data could not be updated", exc_info=True)


def finish_pending_cleanup(conn: sqlite3.Connection) -> None:
    """At startup, clear what a delete of everything could not. The note stays until
    that works."""
    if not (folder().parent / CLEANUP_MARKER).exists():
        return
    usual = conn.execute("PRAGMA busy_timeout").fetchone()[0]
    conn.execute(f"PRAGMA busy_timeout={_CLEANUP_WAIT_MS}")
    try:
        if clear_traces(conn):
            note_pending_cleanup(False)
    finally:
        conn.execute(f"PRAGMA busy_timeout={usual}")


def _prune(keep: Collection[str] = ()) -> None:
    """The last KEEP_LAST stay, none older than KEEP_DAYS, but never fewer than
    KEEP_AT_LEAST. Runs under the lock, so no other thread is writing a .partial."""
    for position, path in enumerate(_paths()):
        if _past_limits(position, path) and path.stem not in keep:
            _remove(path)
    if folder().is_dir():
        for leftover in folder().glob(f"*{_PARTIAL}*"):
            _remove(leftover)


def _past_limits(position: int, path: Path) -> bool:
    """Is the point in this place, counted from the newest, one too many?"""
    oldest = (_now() - timedelta(days=KEEP_DAYS)).strftime(_ID_FORMAT)
    within_limits = position < KEEP_LAST and path.stem >= oldest
    return position >= KEEP_AT_LEAST and not within_limits


def would_push_out() -> int:
    """How many of the saved points saving one more would remove."""
    return sum(_past_limits(position, path) for position, path in enumerate(_paths(), start=1))


def _remove(path: Path) -> None:
    """Best effort: a file that will not go must not stop the action."""
    try:
        path.unlink(missing_ok=True)
    except OSError:
        logger.warning("could not remove %s", path.name, exc_info=True)
