"""Data-management routes (4.14): full DB backup download and restore, restore
points, and delete-everything.

Export (CSV/JSON) lives on the transactions router; this module owns the
whole-DB operations the Settings › Data tab needs.
"""
from __future__ import annotations

import os
import sqlite3
import tempfile
from collections.abc import Collection, Iterator
from contextlib import closing, contextmanager
from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException, UploadFile
from fastapi.responses import FileResponse
from pydantic import BaseModel
from starlette.background import BackgroundTask

from finance_copilot.api.deps import get_db
from finance_copilot.changes.replacing import one_replacement_at_a_time
from finance_copilot.chat.asked import drop_orphaned
from finance_copilot.chat.store import ledger_replaced
from finance_copilot.config import Settings, settings
from finance_copilot.db.connection import app_schema, get_connection, write_transaction
from finance_copilot.db.queries.app_settings import KEY_FIRST, get_llm_config
from finance_copilot.db.restore_points import (
    ACCESS_KEYS,
    FOLDER,
    LOCAL_KEYS,
    SECRET_KEYS,
    UPLOAD_PREFIX,
    changes_lost,
    clear_traces,
    create_restore_point,
    delete_saved_copies,
    forget_marker,
    list_restore_points,
    note_pending_cleanup,
    restore_point_path,
    strip_copy,
    write_copy,
)
from finance_copilot.model_config import origin

router = APIRouter()

# A multi-year personal ledger with vectors is tens of MB; this only stops a
# wrong file (a disk image, a video) from filling the disk.
MAX_RESTORE_BYTES = 1024 * 1024 * 1024
_SQLITE_HEADER = b"SQLite format 3\x00"
_LEDGER_TABLES = {"schema_migrations", "statements", "transactions", "annotations", "app_settings"}
_MIGRATIONS_DIR = Path(__file__).resolve().parents[2] / "db" / "migrations"

# User data cleared by delete-everything, in FK-safe order (children first).
# categories is the seeded taxonomy and is deliberately preserved. vec_items is
# handled separately because it's a virtual table that may be absent.
# The month state goes first: closed months lock the payments, so the wipe would stop on them.
_WIPE_ORDER = (
    "month_closes",
    "month_events",
    "statement_bin",
    "change_log",
    "chat_messages",
    "chat_conversations",
    "chat_checks",
    "change_sets",
    "assistant_permissions",
    "transaction_links",
    "transfer_unpaired",
    "transaction_group_members",
    "transaction_groups",
    "annotation_jobs",
    "embedding_meta",
    "annotations",
    "feedback_stats",
    "learned_rule_suppressions",
    "payee_names",
    "user_rules",
    "people",
    "transactions",
    "statements",
    "import_layouts",
    "accounts",
    "app_settings",
)


BUSY_SORTING = "Finance Copilot is busy categorising. Try again when it finishes."

def _refuse_while_job_running(conn: sqlite3.Connection) -> None:
    """409 while a sort or an update of matching is really running.

    Jobs whose worker died are failed first, so a zombie row can't block a
    whole-ledger change forever. Inside a caller's write transaction nothing is
    committed: a sort claims its job under the same lock, so none can start
    between this check and what the caller does next.
    """
    from finance_copilot.api.routes.annotations import _reap_stale_jobs

    in_callers_transaction = conn.in_transaction
    if _reap_stale_jobs(conn) and not in_callers_transaction:
        conn.commit()
    inflight = conn.execute(
        "SELECT COUNT(*) FROM annotation_jobs WHERE status IN ('queued','running')"
    ).fetchone()[0]
    if inflight:
        raise HTTPException(status_code=409, detail=BUSY_SORTING)


@router.get("/backup")
def backup_database():
    """Download a consistent snapshot of the whole SQLite database.

    Uses SQLite's online backup API so the copy is transactionally consistent
    even with WAL writes in flight - a plain file copy could catch a torn write.
    The snapshot streams from a temp file that's unlinked once sent.
    """
    fd, tmp_path = tempfile.mkstemp(suffix=".db")
    os.close(fd)

    # Backups get shared (bug reports, a new machine), so the copy leaves out the BYOM
    # API key. Restore keeps whatever key the running install has.
    with closing(sqlite3.connect(settings.db_path)) as src:
        write_copy(src, tmp_path)

    return FileResponse(
        tmp_path,
        media_type="application/x-sqlite3",
        filename="finance-copilot-backup.db",
        background=BackgroundTask(os.unlink, tmp_path),
    )


def _validate_backup(path: str) -> None:
    """422 unless `path` is an intact Finance Copilot ledger this build can open."""
    not_a_backup = HTTPException(
        status_code=422, detail="That file isn't a Finance Copilot backup."
    )
    with open(path, "rb") as f:
        if f.read(len(_SQLITE_HEADER)) != _SQLITE_HEADER:
            raise not_a_backup
    # Read-only and without the vec extension: validating must never write to
    # the upload, and integrity_check covers vec0's shadow tables as plain tables.
    probe = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
    try:
        if probe.execute("PRAGMA integrity_check").fetchone()[0] != "ok":
            raise HTTPException(status_code=422, detail="That backup is damaged and can't be restored.")
        tables = {r[0] for r in probe.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
        if not _LEDGER_TABLES <= tables:
            raise not_a_backup
        applied = {r[0] for r in probe.execute("SELECT version FROM schema_migrations")}
    except sqlite3.DatabaseError as e:
        raise HTTPException(status_code=422, detail="That backup is damaged and can't be restored.") from e
    finally:
        probe.close()
    known = {p.name for p in _MIGRATIONS_DIR.glob("*.sql")}
    if applied - known:
        raise HTTPException(
            status_code=422,
            detail="This backup was made by a newer version of Finance Copilot. Update the app, then restore.",
        )


def _replace_ledger(source_path: str | Path, *, label: str, keep: Collection[str] = ()) -> dict:
    """Make the ledger file at `source_path` the live ledger (the caller holds
    one_replacement_at_a_time), after a restore point of
    the current one (`keep` names points that must outlive it).

    The swap uses SQLite's backup API into the live file rather than a file rename,
    which is safe with WAL and with other connections open. Who may connect and what they
    may do without asking stay as they are now. Access and permissions are taken out of the
    source first (a hand-made copy can hold them), so an old one is never live, not even for
    a moment. The API key stays too, unless the copy brings back another service address
    (scheme, host or port): then it is removed, and `key_removed` says so. Everything else
    (model config, review threshold) comes from the copy.
    """
    from finance_copilot.db.lifecycle import reconcile_database

    _validate_backup(str(source_path))
    with closing(get_connection(settings.db_path)) as live, _stripped(source_path) as stripped:
        live.execute("BEGIN IMMEDIATE")
        try:
            _refuse_while_job_running(live)
            kept = live.execute(
                f"SELECT key, value FROM app_settings WHERE key IN ({','.join('?' * len(SECRET_KEYS))})",
                SECRET_KEYS,
            ).fetchall()
            granted = [dict(r) for r in live.execute("SELECT * FROM assistant_permissions")]
            # The key goes only to the address it was saved for. A copy that brings back
            # another address leaves no key: stored empty, so one from the environment
            # is not sent there either.
            now = get_llm_config(live, include_secret=True)
            moved = origin(now["llm_base_url"]) != origin(_address_in(stripped))
            key_removed = moved and bool(now["llm_api_key"])
            if moved:
                kept = [row for row in kept if row["key"] != "llm_api_key"]
                kept.append({"key": "llm_api_key", "value": ""})
            point = create_restore_point(live, reason="restore", label=label, keep=keep)
            # The copy below needs the lock this transaction holds, so it is given up here
            # and taken again by the copy's first step.
            live.commit()
        except BaseException:
            live.rollback()
            raise
        ledger_replaced()  # a chat turn under way writes nothing from here on
        with closing(sqlite3.connect(stripped)) as source:
            source.backup(live)
        forget_marker(live)
        _keep_settings(live, [row for row in kept if row["key"] not in ACCESS_KEYS])
        live.commit()
        reconcile_database(live, after_restore=True)
        # Access and permissions last and together: cut off before this, both stay off.
        _keep_settings(live, [row for row in kept if row["key"] in ACCESS_KEYS])
        for row in granted:  # after the migrations: an older copy has no such table before
            live.execute(
                f"INSERT INTO assistant_permissions ({', '.join(row)}) VALUES ({', '.join('?' * len(row))})",
                list(row.values()),
            )
        live.commit()
        drop_orphaned(live)  # the permissions kept are of now, the conversations of the copy
        counts = {
            table: live.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0]
            for table in ("statements", "transactions", "annotations")
        }
    # safety_copy: where the replaced ledger went, for the message the page shows.
    return {
        **counts, "safety_copy": f"{FOLDER}/{point['id']}.db", "restore_point": point,
        "key_removed": key_removed,
    }


def _address_in(ledger: str) -> str:
    """The OpenAI-compatible address a ledger file would bring back."""
    with closing(sqlite3.connect(ledger)) as conn:
        found = conn.execute("SELECT value FROM app_settings WHERE key = 'llm_base_url'").fetchone()
    return found[0] if found else Settings().llm_base_url


def _keep_settings(conn: sqlite3.Connection, rows: list[sqlite3.Row]) -> None:
    conn.executemany(
        "INSERT INTO app_settings (key, value) VALUES (?, ?) "
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        [(row["key"], row["value"]) for row in rows],
    )


@contextmanager
def _stripped(source_path: str | Path) -> Iterator[str]:
    """A temporary copy of a ledger file that holds no access, permissions or changes
    waiting. A key a hand-made copy carries stays: the live one, if any, replaces it."""
    fd, path = tempfile.mkstemp(suffix=".db", prefix=UPLOAD_PREFIX, dir=Path(settings.db_path).resolve().parent)
    os.close(fd)
    try:
        with closing(sqlite3.connect(source_path)) as source, closing(sqlite3.connect(path)) as copy:
            source.backup(copy)
            copy.execute("PRAGMA journal_mode=DELETE")
            _keep_only_own_guards(copy)
            strip_copy(copy, LOCAL_KEYS)
            copy.commit()
        yield path
    finally:
        _remove_database(path)


def _keep_only_own_guards(copy: sqlite3.Connection) -> None:
    """A file can carry triggers and views of anybody's making, and they would run in the
    live ledger: one that plants a token, say. Every one is dropped, before anything is
    written that could set it off, and the app's own for the copy's version are put back
    (the closed months' locks). The caller commits."""
    try:
        for kind in ("trigger", "view"):  # a view's own triggers go before it does
            for (name,) in copy.execute("SELECT name FROM sqlite_master WHERE type = ?", (kind,)).fetchall():
                quoted = name.replace('"', '""')
                copy.execute(f'DROP {kind.upper()} "{quoted}"')
        tables, guards = app_schema([r[0] for r in copy.execute("SELECT version FROM schema_migrations")])
        # Checked here, before the live ledger is touched: a view may have stood for one.
        if tables - {r[0] for r in copy.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}:
            raise HTTPException(
                status_code=422, detail="That backup is missing part of its data and can't be restored.")
        for sql in guards:
            copy.execute(sql)
    except sqlite3.Error as e:
        raise HTTPException(status_code=422, detail="That backup is damaged and can't be restored.") from e


def _remove_database(path: str) -> None:
    for suffix in ("", "-wal", "-shm", "-journal"):
        try:
            os.unlink(path + suffix)
        except FileNotFoundError:
            pass


@router.post("/restore")
def restore_database(file: UploadFile):
    """Replace the ledger with an uploaded backup. A restore point of the current
    ledger is saved first, so a wrong restore is recoverable."""
    with one_replacement_at_a_time():
        data_dir = Path(settings.db_path).resolve().parent
        fd, upload_path = tempfile.mkstemp(suffix=".db", prefix=UPLOAD_PREFIX, dir=data_dir)
        try:
            with os.fdopen(fd, "wb") as out:
                size = 0
                while chunk := file.file.read(1024 * 1024):
                    size += len(chunk)
                    if size > MAX_RESTORE_BYTES:
                        raise HTTPException(status_code=413, detail="That file is too large to be a backup.")
                    out.write(chunk)
            return _replace_ledger(upload_path, label="Before restoring a backup")
        finally:
            _remove_database(upload_path)


@router.get("/restore-points")
def get_restore_points():
    """The copies of the ledger saved before actions that cannot be undone, newest first."""
    return list_restore_points()


@router.get("/restore-points/{point_id}/lost")
def lost_by_going_back(point_id: str, conn: sqlite3.Connection = Depends(get_db)):
    """`changes`: how many of the person's changes going back to the point would take away,
    null when that cannot be known. Asked for one point, when the person wants to go back:
    it reads the whole copy's log."""
    path = restore_point_path(point_id)
    if path is None:
        raise HTTPException(status_code=404, detail="That restore point isn't there any more.")
    return {"changes": changes_lost(conn, path)}


@router.post("/restore-points/{point_id}/restore")
def restore_from_point(point_id: str):
    """Take the whole ledger back to a restore point. Everything done since is lost from
    the ledger, but a fresh restore point is saved first, so this can be reversed too."""
    with one_replacement_at_a_time():
        path = restore_point_path(point_id)
        if path is None:
            raise HTTPException(status_code=404, detail="That restore point isn't there any more.")
        return _replace_ledger(path, label="Before going back to a restore point", keep={point_id})


@router.get("/demo")
def demo_status(conn: sqlite3.Connection = Depends(get_db)):
    """Whether the ledger holds the bundled sample data, and whether real
    statements sit next to it (a 0.1.2 ledger could end up with both)."""
    from finance_copilot.demo_seed import DEMO_STATEMENTS, has_demo_data

    loaded = has_demo_data(conn)
    mixed = loaded and conn.execute(
        f"SELECT EXISTS (SELECT 1 FROM statements WHERE id NOT IN ({DEMO_STATEMENTS}))"
    ).fetchone()[0] == 1
    return {"loaded": loaded, "mixed": mixed}


@router.post("/demo")
def load_demo_data(conn: sqlite3.Connection = Depends(get_db)):
    """Seed the bundled demo ledger so a fresh install has something to explore.

    Refused once real statements exist - demo rows must never mix into a real
    ledger. Re-running on an already-demo DB is a no-op top-up (idempotent
    inserts); DELETE /demo is the way back.
    """
    from finance_copilot.clock import today
    from finance_copilot.demo_seed import DEMO_STATEMENTS, seed

    non_demo = conn.execute(
        f"SELECT COUNT(*) FROM statements WHERE id NOT IN ({DEMO_STATEMENTS})"
    ).fetchone()[0]
    if non_demo:
        raise HTTPException(
            status_code=409,
            detail="You already have real statements - sample data won't be mixed into them.",
        )
    return seed(conn, today())


@router.delete("/demo")
def remove_demo_data(conn: sqlite3.Connection = Depends(get_db)):
    """Remove the sample data and nothing else; anything the user added stays."""
    from finance_copilot.demo_seed import wipe

    _refuse_while_job_running(conn)
    return {"transactions": wipe(conn)}


class DeleteAllRequest(BaseModel):
    delete_saved_copies: bool = False


@router.post("/delete-all")
def delete_all(body: DeleteAllRequest | None = None, conn: sqlite3.Connection = Depends(get_db)):
    """Remove all user data (statements, transactions, annotations, groups, people,
    embeddings, settings, the statement bin), keeping only the seeded category taxonomy.
    A restore point is saved first. Vacuum afterward so the file actually shrinks.

    With `delete_saved_copies` there is no way back: no restore point is saved, and the
    ones there, with the copies older versions made, go too. They go last, so a wipe
    that fails leaves them. `copies_left` names any that could not be removed, and
    `traces_left` says that another program kept the ledger file from being cleared of
    what was deleted; the next start does it.

    Refused while any job is waiting or running: a sort writing into rows that
    vanish under it dies with a foreign-key error."""
    with one_replacement_at_a_time():
        return _wipe_everything(conn, forget_copies=body is not None and body.delete_saved_copies)


def _wipe_everything(conn: sqlite3.Connection, *, forget_copies: bool) -> dict:
    point = None
    deleted: dict[str, int] = {}
    conn.commit()
    # Defer FK enforcement so the wipe order can't trip on a transient dangling
    # reference mid-batch; the set we clear is self-contained. SQLite only takes
    # this setting outside a transaction.
    conn.execute("PRAGMA foreign_keys=OFF")
    try:
        with write_transaction(conn):
            _refuse_while_job_running(conn)
            if not forget_copies:
                point = create_restore_point(conn, reason="delete_all", label="Before deleting all data")
            for table in _WIPE_ORDER:
                deleted[table] = conn.execute(f"DELETE FROM {table}").rowcount
            # Virtual vector table may not exist without the sqlite-vec extension.
            try:
                conn.execute("DELETE FROM vec_items")
            except sqlite3.OperationalError:
                pass
    finally:
        conn.execute("PRAGMA foreign_keys=ON")
    # The wipe is committed: nothing from here may turn the answer into a failure.
    ledger_replaced()  # conversations kept in memory too; a chat turn under way writes nothing
    # The model settings are gone from the ledger, so from memory too: the key with them.
    defaults = Settings()
    for key in KEY_FIRST:
        setattr(settings, key, getattr(defaults, key))
    cleared = clear_traces(conn)
    copies_left = delete_saved_copies() if forget_copies else []
    # Only someone who asked for the copies to go is told of traces, and has them cleared
    # at the next start.
    traces_left = forget_copies and not cleared
    if cleared or traces_left:
        note_pending_cleanup(traces_left)
    return {
        "deleted": deleted,
        "restore_point": point,
        "copies_left": copies_left,
        "traces_left": traces_left,
    }
