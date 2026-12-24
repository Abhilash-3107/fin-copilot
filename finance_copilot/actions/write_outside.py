"""Changes that are not rows of the ledger: sorting, adding a file, restore points,
deleting everything, matching memory, settings, the model and access (changes/engine.py).

Asking only describes; approving performs. None can be allowed for good. The person says
yes to two sentences, so `perform` first checks they still say the same, and every one the
app refuses in the demo is refused here, when asked and again when approved (the demo's
guard is on the app's routes, which an approval does not pass)."""
from __future__ import annotations

import os
import sqlite3
import stat
import threading
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path
from typing import Literal

from pydantic import BaseModel, Field

from finance_copilot.actions.errors import ActionError
from finance_copilot.actions.filters import Month, Text
from finance_copilot.actions.registry import (
    ActionInput,
    action,
    clean_text,
    get_action,
    in_summary,
    mask_numbers,
    quoted,
)
from finance_copilot.actions.write_common import count
from finance_copilot.actions.write_statements import refuse_in_demo
from finance_copilot.assistant import access
from finance_copilot.changes import replacing
from finance_copilot.config import Settings, settings
from finance_copilot.db.connection import write_transaction
from finance_copilot.db.queries.accounts import account_labels, label_for_statement
from finance_copilot.db.queries.app_settings import (
    _LLM_KEYS,
    KEY_FIRST,
    _set,
    get_confidence_threshold,
    get_dev_mode,
    get_llm_config,
    set_confidence_threshold,
    set_dev_mode,
    set_llm_config,
)
from finance_copilot.db.queries.embeddings import has_embeddings
from finance_copilot.db.queries.months import MonthConflict, closed_months, month_label
from finance_copilot.db.queries.transactions import list_transactions
from finance_copilot.db.restore_points import (
    KEEP_AT_LEAST,
    KEEP_DAYS,
    KEEP_LAST,
    changes_lost,
    create_restore_point,
    list_restore_points,
    restore_point_path,
    would_push_out,
)
from finance_copilot.demo_seed import has_demo_data
from finance_copilot.model_config import (
    NOT_AN_ADDRESS,
    choice_problem,
    current_where_text_goes,
    origin,
    plain_for_an_assistant,
    shown_address,
    where_text_goes,
)

_SUFFIXES = (".pdf", ".csv", ".xlsx", ".xls")
_CHANGED = (
    "What this would do has changed since it was asked, so nothing was done. Look again and ask again."
)


def _as_approved(conn: sqlite3.Connection, handler: type, inp, change) -> None:
    """Refuse unless what would be done now is still described by the words approved."""
    from finance_copilot.changes.engine import Change

    said = conn.execute(
        "SELECT summary, consequence FROM change_sets WHERE id = ?", (change.record_id,)).fetchone()
    now = Change(change.actor)
    try:
        handler.describe(conn, inp, now)
    except _Busy:
        raise
    except ActionError as error:
        if settings.demo_mode:
            raise
        raise ActionError("stale", error.message) from None
    if said is None or (now.summary, now.consequence or None) != (said["summary"], said["consequence"]):
        raise ActionError("stale", _CHANGED)


class _Busy(ActionError):
    """A job is running: nothing has moved, it is only too early."""


def _refuse_busy(conn: sqlite3.Connection) -> None:
    """While a job runs, without touching the jobs: describing writes nothing."""
    found = conn.execute(
        "SELECT id FROM annotation_jobs WHERE status IN ('queued','running') ORDER BY created_at LIMIT 1"
    ).fetchone()
    if found:
        raise _Busy(
            "conflict",
            f"Finance Copilot is busy with a job (id {found[0]}). get_job says how far it is; ask again after.")


# --- sorting -----------------------------------------------------------------------------


def _to_sort(conn: sqlite3.Connection, inp) -> tuple[list[str], str]:
    """The transactions a sort would look at, and what they are called."""
    if (inp.month is None) == (inp.statement_id is None):
        raise ActionError("invalid_input", "Name a month or a statement_id, one of the two.")
    if inp.statement_id:
        found = conn.execute("SELECT * FROM statements WHERE id = ?", (inp.statement_id,)).fetchone()
        if found is None:
            raise ActionError("not_found", "There is no statement with that id. list_accounts has them.")
        rows = list_transactions(conn, statement_id=inp.statement_id, unannotated=True)
        name = in_summary(label_for_statement(account_labels(conn), found))
    else:
        rows = [t for t in list_transactions(conn, unannotated=True) if str(t["txn_date"])[:7] == inp.month]
        name = month_label(inp.month)
    closed = closed_months(conn)
    return [t["id"] for t in rows if str(t["txn_date"])[:7] not in closed], name


class _Job(BaseModel):
    job_id: str


@action(name="start_sorting", effect="write", summary="Categorise what is still uncategorised in a month or statement",
        tier="change", destructive=False, idempotent=True)
class StartSorting:
    outside = True

    class Input(ActionInput):
        month: Month | None = Field(None, description="The month, as YYYY-MM. Give it or statement_id")
        statement_id: Text | None = Field(None, description="A statement's id, from list_accounts")

    Output = _Job

    @staticmethod
    def describe(conn, inp, change) -> None:
        _refuse_busy(conn)
        ids, name = _to_sort(conn, inp)
        if not ids:
            raise ActionError("conflict", "Nothing there is waiting to be categorised.")
        change.summary = f"Categorise {count(len(ids), 'transaction')} of {name}"
        change.consequence = (
            f"{current_where_text_goes(conn)} Categories are written as it goes and cannot be taken back in "
            "one step, though each can be changed afterwards.")

    @staticmethod
    def perform(conn, inp, change) -> _Job:
        from finance_copilot.api.routes.annotations import enqueue_annotation_job

        _as_approved(conn, StartSorting, inp, change)
        ids, _ = _to_sort(conn, inp)
        job = enqueue_annotation_job(conn, inp.statement_id, transaction_ids=None if inp.statement_id else ids)
        if job.get("attached"):
            raise ActionError("conflict", f"Another job started first (id {job['job_id']}). Ask again after it.")
        return _Job(job_id=job["job_id"])


# --- adding a statement ------------------------------------------------------------------


def _open_without_links(path: str) -> int:
    """A descriptor for `path`, following no link at any step: a folder or the file
    swapped for a link after the person approved it stops here."""
    if os.open not in os.supports_dir_fd:  # Windows
        if os.path.realpath(path) != path:
            raise OSError("a link")
        fd = os.open(path, os.O_RDONLY | getattr(os, "O_BINARY", 0))
        seen, got = os.lstat(path), os.fstat(fd)
        if (seen.st_dev, seen.st_ino) != (got.st_dev, got.st_ino):
            os.close(fd)
            raise OSError("a link")
        return fd
    parts = Path(path).parts
    fd = os.open(parts[0], os.O_RDONLY | os.O_DIRECTORY)
    try:
        for part in parts[1:-1]:
            step = os.open(part, getattr(os, "O_PATH", os.O_RDONLY) | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
            os.close(fd)
            fd = step
        # Non-blocking, so that a pipe put in the file's place cannot hold the app.
        return os.open(parts[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
    finally:
        os.close(fd)


def _size_words(size: int) -> str:
    return f"{size} bytes" if size < 1024 else f"{size / 1024:,.0f} KB"


def _stamp(found: os.stat_result) -> tuple:
    """What tells one state of a file from another. The change time cannot be set back."""
    return found.st_size, found.st_mtime_ns, found.st_ctime_ns, found.st_ino, found.st_dev


def _readable_bytes(inp) -> bytes:
    from finance_copilot.pipeline.intake import MAX_UPLOAD_BYTES

    try:
        fd = _open_without_links(inp.path)
    except OSError:
        raise ActionError("conflict", "That file is not there any more, or is now a link. Ask again.") from None
    with os.fdopen(fd, "rb") as file:
        found = os.fstat(file.fileno())
        asked = (inp.size, inp.modified_ns, inp.changed_ns, inp.inode, inp.device)
        changed = ActionError(
            "conflict", "The file changed after it was asked for, so nothing was added. Ask again.")
        if not stat.S_ISREG(found.st_mode) or _stamp(found) != asked:
            raise changed
        contents = file.read(MAX_UPLOAD_BYTES + 1)
        if _stamp(os.fstat(file.fileno())) != asked:  # written while it was read
            raise changed
    if len(contents) > MAX_UPLOAD_BYTES:
        raise ActionError("invalid_input", "That file is too large to be a statement.")
    return contents


def _refuse_sample_data(conn) -> None:
    if has_demo_data(conn):
        raise ActionError(
            "conflict",
            "The sample data is still here. The person removes it first (Settings > Your data), "
            "so it does not mix with their own.")


@action(name="add_statement", effect="write", summary="Add a bank statement from a file on this computer",
        tier="change", destructive=False, idempotent=True)
class AddStatement:
    """The path is fixed when asked, with links resolved, and the file is opened only once
    the person approved it."""

    outside = True

    class Input(ActionInput):
        path: str
        asked_as: str
        size: int
        modified_ns: int
        changed_ns: int
        inode: int
        device: int

    class AgentInput(ActionInput):
        path: str = Field(max_length=1000, description="The file's full path: a .pdf, .csv, .xlsx or .xls statement")

    class Output(BaseModel):
        statement_id: str
        account: str
        transactions_added: int
        already_there: int
        job_id: str | None

    @staticmethod
    def from_agent(conn, inp) -> AddStatement.Input:
        from finance_copilot.pipeline.intake import MAX_UPLOAD_BYTES

        def shown_as_it_is(path: str) -> None:
            # A path the person cannot be shown as it is cannot be approved.
            if clean_text(path, None) != mask_numbers(path):
                raise ActionError(
                    "invalid_input",
                    "That path holds hidden characters or unusual spaces. The person can add the file in the app.")

        def refuse_network(path: str) -> None:
            # Looking at such a path already talks to the machine it names.
            if path.replace("\\", "/").startswith("//"):
                raise ActionError(
                    "invalid_input", "A file on a network path cannot be added this way. The person can add it in the app.")

        refuse_network(inp.path)
        if not os.path.isabs(inp.path):
            raise ActionError("invalid_input", "Give the file's full path.")
        shown_as_it_is(inp.path)
        try:
            real = os.path.realpath(inp.path)
            refuse_network(real)
            shown_as_it_is(real)
            if not real.lower().endswith(_SUFFIXES):
                raise ActionError("invalid_input", "Only a .pdf, .csv, .xlsx or .xls file can be added.")
            found = os.stat(real)
        except (OSError, ValueError):
            raise ActionError("not_found", "There is no file at that path.") from None
        if not stat.S_ISREG(found.st_mode):
            raise ActionError("invalid_input", "That path is not a file.")
        if found.st_size > MAX_UPLOAD_BYTES:
            raise ActionError("invalid_input", "That file is too large to be a statement.")
        return AddStatement.Input(
            path=real, asked_as=inp.path, size=found.st_size, modified_ns=found.st_mtime_ns,
            changed_ns=found.st_ctime_ns, inode=found.st_ino, device=found.st_dev)

    @staticmethod
    def describe(conn, inp, change) -> None:
        refuse_in_demo(change)
        _refuse_sample_data(conn)
        # Paths are the assistant's words: they stand in quotes, and the file read comes
        # last, so that nothing follows that could be taken for part of it.
        name = os.path.basename(inp.path)
        name = name if len(name) <= 120 else "\u2026" + name[-120:]
        change.verbatim = True
        change.summary = f"Add the statement file {quoted(name)}"
        when = datetime.fromtimestamp(inp.modified_ns / 1e9, timezone.utc).strftime("%Y-%m-%d %H:%M UTC")
        link = "" if inp.asked_as == inp.path else (
            f" It was asked for through a link, {quoted(inp.asked_as)}, which leads to the file named last.")
        change.consequence = (
            f"Finance Copilot opens and reads one file ({_size_words(inp.size)}, changed {when}). Its "
            f"transactions are added to your records and categorised. {current_where_text_goes(conn)}{link} "
            f"The file: {quoted(inp.path)}")

    @staticmethod
    def perform(conn, inp, change) -> AddStatement.Output:
        from finance_copilot.parsers import spreadsheet as sheet
        from finance_copilot.pipeline import ingest
        from finance_copilot.pipeline.intake import ingest_pdf_bytes, landed
        from finance_copilot.pipeline.spreadsheet_ingest import NeedsAnswer, ingest_spreadsheet

        _as_approved(conn, AddStatement, inp, change)
        contents = _readable_bytes(inp)
        in_app = "Add it in the app."
        kind = sheet.sniff_kind(contents)
        if kind is None:
            raise ActionError("invalid_input", "That file is not a PDF, CSV, XLSX or XLS statement.")
        # What a file holds is never repeated: the reason goes to whoever asked.
        try:
            if kind == "pdf":
                statement = ingest_pdf_bytes(contents, None, conn)
            else:
                statement = ingest_spreadsheet(conn, contents)
        except (ingest.DuplicateStatementError, ingest.NothingNewError) as e:
            raise ActionError("conflict", str(e)) from None
        except MonthConflict as e:
            raise ActionError("month_closed", e.detail) from None
        except ingest.PasswordRequiredError:
            raise ActionError("conflict", f"That file is protected by a password. {in_app}") from None
        except NeedsAnswer:
            raise ActionError("conflict", f"The app has a question about that spreadsheet. {in_app}") from None
        except ingest.OverlapNeedsConfirmation:
            raise ActionError(
                "conflict", f"It covers days an account already has and matches little there. {in_app}") from None
        except Exception as e:
            raise ActionError(
                "conflict", f"That file could not be read as a statement. {in_app} It says why.") from e
        told = landed(conn, statement)
        change.verbatim = False
        change.summary = (
            f"Added {count(told['rows_added'], 'transaction')} to {in_summary(told['account_label'])} from a file")
        return AddStatement.Output(
            statement_id=told["id"], account=told["account_label"], transactions_added=told["rows_added"],
            already_there=told["rows_already_in"], job_id=told["sorting_job_id"])


# --- restore points ----------------------------------------------------------------------


class _Point(BaseModel):
    restore_point_id: str


@action(name="create_backup", effect="write", summary="Save a restore point of the records as they are now",
        tier="heavy", destructive=False, idempotent=False)
class CreateBackup:
    outside = True
    saves_point = True

    class Input(ActionInput):
        pass

    Output = _Point

    @staticmethod
    def describe(conn, inp, change) -> None:
        refuse_in_demo(change)
        change.summary = "Save a restore point of your records"
        kept = (f"Restore points are kept up to {KEEP_LAST} and {KEEP_DAYS} days, and never fewer than "
                f"{KEEP_AT_LEAST}.")
        gone = would_push_out()
        change.consequence = kept if not gone else (
            f"{kept} Saving this one removes {count(gone, 'older one')} for good.")

    @staticmethod
    def perform(conn, inp, change) -> _Point:
        _as_approved(conn, CreateBackup, inp, change)
        with write_transaction(conn):
            point = create_restore_point(conn, reason="backup", label="Saved when an assistant asked")
        return _Point(restore_point_id=point["id"])


def _point(point_id: str) -> tuple[Path, dict]:
    path = restore_point_path(point_id)
    found = next((p for p in list_restore_points() if p["id"] == point_id), None)
    if path is None or found is None:
        raise ActionError("not_found", "There is no restore point with that id. list_restore_points has them.")
    return path, found


def _config_in(path: Path) -> dict:
    """The model settings the copy at `path` would bring back."""
    defaults = Settings()
    cfg = {key: getattr(defaults, key) for key in _LLM_KEYS}
    with closing(sqlite3.connect(f"{path.as_uri()}?mode=ro", uri=True)) as copy:
        cfg.update(copy.execute(
            f"SELECT key, value FROM app_settings WHERE key IN ({','.join('?' * len(_LLM_KEYS))})", _LLM_KEYS))
    cfg.pop("llm_api_key", None)
    return cfg


def _totals(conn) -> tuple[int, int]:
    return (conn.execute("SELECT COUNT(*) FROM statements").fetchone()[0],
            conn.execute("SELECT COUNT(*) FROM transactions").fetchone()[0])


@action(name="restore_backup", effect="write", summary="Take all the records back to a restore point",
        tier="heavy", destructive=True, idempotent=True)
class RestoreBackup:
    outside = True
    saves_point = True
    keeps = ("key_removed",)  # of the answer, in the record written after the ledger is replaced

    class Input(ActionInput):
        id: Text = Field(description="A restore point's id, from list_restore_points")

    class Output(BaseModel):
        statements: int
        transactions: int
        safety_restore_point_id: str
        key_removed: bool = Field(description="The API key was removed: the copy uses another address")

    @staticmethod
    def describe(conn, inp, change) -> None:
        refuse_in_demo(change)
        _refuse_busy(conn)
        path, point = _point(inp.id)
        statements, transactions = _totals(conn)
        lost = changes_lost(conn, path)
        change.summary = (
            f"Go back to the restore point of {point['created_at']} UTC ({clean_text(point['label'])})")
        listed = f" That includes {count(lost, 'change')} listed in Changes." if lost else ""
        cfg, then = get_llm_config(conn, include_secret=True), _config_in(path)
        model = ""
        if any(cfg[k] != then[k] for k in then):
            model = f"The model settings go back too: {where_text_goes(then)}"
            if cfg["llm_api_key"] and origin(cfg["llm_base_url"]) != origin(then["llm_base_url"]):
                model += (" The saved API key is removed, because the address then was another one. "
                          "It is entered again in Settings.")
        change.consequence = " ".join(filter(None, [
            f"Your records become what they were then: {count(point['payments'], 'transaction')} in "
            f"{count(point['statements'], 'statement')}, where there are {transactions} in {statements} now.",
            f"Everything added or changed since, by you, an assistant or sorting, is taken away.{listed}", model,
            "Changes waiting for approval are dropped. Who may connect and what is always allowed stay as now.",
            "A restore point of how things are now is saved first.",
        ]))

    @staticmethod
    def perform(conn, inp, change) -> RestoreBackup.Output:
        from finance_copilot.api.routes.data import _replace_ledger

        with replacing.one_replacement_at_a_time():
            _as_approved(conn, RestoreBackup, inp, change)
            path, _ = _point(inp.id)
            done = _replace_ledger(path, label="Before going back to a restore point", keep={inp.id})
        return RestoreBackup.Output(
            statements=done["statements"], transactions=done["transactions"],
            safety_restore_point_id=done["restore_point"]["id"], key_removed=done["key_removed"])


# --- delete everything -------------------------------------------------------------------


@action(name="delete_all_data", effect="write", summary="Delete all the person's data",
        tier="heavy", destructive=True, idempotent=True)
class DeleteAllData:
    """The saved restore points always stay: only the person can have those deleted."""

    outside = True
    saves_point = True

    class Input(ActionInput):
        pass

    class Output(BaseModel):
        restore_point_id: str

    @staticmethod
    def describe(conn, inp, change) -> None:
        refuse_in_demo(change)
        _refuse_busy(conn)
        statements, transactions = _totals(conn)
        change.summary = "Delete all your data"
        change.consequence = (
            f"Deletes {count(statements, 'statement')} and {count(transactions, 'transaction')} with their "
            "categories and notes, your people, groups, rules and settings, the saved API key, deleted "
            "statements in the bin and the list of changes. Access for assistants is turned off and what was "
            "always allowed is removed. A restore point is saved first and the saved ones are kept: going back "
            "to it brings the records back, but not the API key or access.")

    @staticmethod
    def perform(conn, inp, change) -> DeleteAllData.Output:
        from finance_copilot.api.routes.data import _wipe_everything

        with replacing.one_replacement_at_a_time():
            _as_approved(conn, DeleteAllData, inp, change)
            done = _wipe_everything(conn, forget_copies=False)
        return DeleteAllData.Output(restore_point_id=done["restore_point"]["id"])


# --- matching memory ---------------------------------------------------------------------


@action(name="rebuild_memory", effect="write", summary="Bring matching memory up to date with the matching model",
        tier="heavy", destructive=False, idempotent=True)
class RebuildMemory:
    outside = True
    saves_point = True  # the rebuild saves its own, when there is anything to lose

    class Input(ActionInput):
        pass

    Output = _Job

    @staticmethod
    def describe(conn, inp, change) -> None:
        from finance_copilot.pipeline.embed import matching_unavailable_reason

        if reason := matching_unavailable_reason():
            raise ActionError("conflict", reason)
        _refuse_busy(conn)
        cfg = get_llm_config(conn)
        where = where_text_goes({**cfg, "llm_provider": "none"}) if cfg["embedding_provider"] == "ollama" \
            else "The matching model runs on this computer."
        change.summary = "Rebuild matching memory"
        change.consequence = (
            "Past transactions are matched again where that is out of date. If the matching model was changed, "
            f"what was built with the old one is replaced. A restore point is saved first. {where}")

    @staticmethod
    def perform(conn, inp, change) -> _Job:
        from finance_copilot.api.routes.embeddings import _run_reembed_job, enqueue_reembed_job

        _as_approved(conn, RebuildMemory, inp, change)
        busy, job_id = enqueue_reembed_job(conn, save_restore_point=True)
        if busy is not None:
            raise ActionError("conflict", f"Another job started first (id {busy['id']}). Ask again after it.")
        threading.Thread(target=_run_reembed_job, args=(job_id,), daemon=True, name="rebuild-matching").start()
        return _Job(job_id=job_id)


class _Removed(BaseModel):
    removed: int


@action(name="clear_memory", effect="write", summary="Empty matching memory, the store of past transactions to match",
        tier="heavy", destructive=True, idempotent=True)
class ClearMemory:
    outside = True

    class Input(ActionInput):
        pass

    Output = _Removed

    @staticmethod
    def describe(conn, inp, change) -> None:
        if not has_embeddings(conn):
            raise ActionError("conflict", "Matching memory is empty already.")
        _refuse_busy(conn)
        change.summary = "Empty matching memory"
        change.consequence = (
            "Past transactions stop helping to categorise new ones until matching memory is built again, which "
            "the app also does by itself when it next starts, if its matching model is there. Your records and "
            "categories stay. A restore point is saved first.")

    @staticmethod
    def perform(conn, inp, change) -> _Removed:
        _as_approved(conn, ClearMemory, inp, change)
        with write_transaction(conn):
            _refuse_busy(conn)
            removed = conn.execute("DELETE FROM embedding_meta").rowcount
            try:
                conn.execute("DELETE FROM vec_items")
            except sqlite3.OperationalError:  # no vector table without the sqlite-vec extension
                pass
        return _Removed(removed=removed)


# --- settings ----------------------------------------------------------------------------


@action(name="update_settings", effect="write", summary="Change when to ask about a guess, or developer mode",
        tier="access", destructive=False, idempotent=True)
class UpdateSettings:
    outside = True

    class Input(ActionInput):
        confidence_percent: int | None = Field(
            None, ge=0, le=100, description="Guesses less sure than this wait to be checked, in whole percents")
        developer_mode: bool | None = Field(None, description="Show how each guess was made")

    class Output(BaseModel):
        confidence_percent: int
        developer_mode: bool

    @staticmethod
    def describe(conn, inp, change) -> None:
        said, means = [], []
        now = round(get_confidence_threshold(conn) * 100)
        if inp.confidence_percent is not None and inp.confidence_percent != now:
            said.append(f"check guesses less sure than {inp.confidence_percent}% (now {now}%)")
            means.append("More guesses wait for you to check." if inp.confidence_percent > now
                         else "Fewer guesses wait for you: less sure ones count as categorised.")
        dev = get_dev_mode(conn)
        if inp.developer_mode is not None and inp.developer_mode != dev:
            said.append(f"switch developer mode {'on' if inp.developer_mode else 'off'}")
            means.append("Check shows how each guess was made." if inp.developer_mode
                         else "Check stops showing how guesses were made.")
        if not said:
            raise ActionError("conflict", "Those settings are already so.")
        change.summary = f"Change settings: {', '.join(said)}"
        change.consequence = " ".join(means)

    @staticmethod
    def perform(conn, inp, change) -> UpdateSettings.Output:
        _as_approved(conn, UpdateSettings, inp, change)
        with replacing.ledger_write(), write_transaction(conn):
            if inp.confidence_percent is not None:
                set_confidence_threshold(conn, inp.confidence_percent / 100)
            if inp.developer_mode is not None:
                set_dev_mode(conn, inp.developer_mode)
        return UpdateSettings.Output(
            confidence_percent=round(get_confidence_threshold(conn) * 100), developer_mode=get_dev_mode(conn))


# --- the model ---------------------------------------------------------------------------

_PROVIDER_WORDS = {"ollama": "Ollama", "openai": "an OpenAI-compatible service", "local": "the built-in model",
                   "none": "no model"}


def _model_changes(conn, inp) -> tuple[dict, dict]:
    """(the configuration now, what would be written). Refuses what cannot be saved."""
    from finance_copilot.local_llm import MODEL_MANIFEST, model_path

    given = {k: v for k, v in inp.model_dump().items() if v is not None}
    for key in ("ollama_url", "llm_base_url"):
        if key in given and not plain_for_an_assistant(given[key]):
            raise ActionError("invalid_input", NOT_AN_ADDRESS)
    if "local_llm_model" in given and given["local_llm_model"] not in MODEL_MANIFEST:
        raise ActionError("invalid_input", f"The built-in models are: {', '.join(sorted(MODEL_MANIFEST))}.")
    if problem := choice_problem(given):
        raise ActionError("invalid_input", problem)
    cfg = get_llm_config(conn, include_secret=True)
    values = {k: v for k, v in given.items() if v != cfg[k]}
    if not values:
        raise ActionError("conflict", "The model is already set like that.")
    new = {**cfg, **values}
    if new["llm_provider"] == "openai" and not new["llm_base_url"]:
        raise ActionError("invalid_input", "An OpenAI-compatible service needs an address (llm_base_url).")
    if new["llm_provider"] == "local" and values.keys() & {"llm_provider", "local_llm_model"} \
            and not model_path(new["local_llm_model"]).exists():
        raise ActionError(
            "conflict", "The built-in model is not downloaded. The person downloads it in Settings first.")
    return cfg, values


def _drops_key(cfg: dict, values: dict) -> bool:
    """A key is only ever sent to the scheme, host and port it was saved for."""
    return "llm_base_url" in values and origin(values["llm_base_url"]) != origin(cfg["llm_base_url"])


@action(name="set_model", effect="write", summary="Change which AI model the app asks, and where",
        tier="access", destructive=True, idempotent=True)
class SetModel:
    """No argument takes an API key: that is typed into the app."""

    outside = True
    unclearable = dict.fromkeys(
        ("llm_provider", "llm_base_url", "llm_model", "ollama_url", "ollama_model", "local_llm_model",
         "embedding_provider"),
        "A model setting cannot be emptied here. Give the new value, or leave it out.")

    class Input(ActionInput):
        llm_provider: Literal["ollama", "openai", "local", "none"] | None = Field(
            None, description="Who categorises: Ollama, an OpenAI-compatible service, the built-in model or none")
        llm_base_url: str | None = Field(
            None, max_length=200, description="The OpenAI-compatible service's address. A new one drops the key")
        llm_model: str | None = Field(None, max_length=200, description="The model's name on that service")
        ollama_url: str | None = Field(None, max_length=200, description="Ollama's address")
        ollama_model: str | None = Field(None, max_length=200, description="The model's name in Ollama")
        local_llm_model: str | None = Field(None, max_length=200, description="Which built-in model")
        embedding_provider: Literal["ollama", "local", "none"] | None = Field(
            None, description="What matches a transaction to past ones")

    class Output(BaseModel):
        provider: str
        matching_provider: str
        key_removed: bool

    @staticmethod
    def describe(conn, inp, change) -> None:
        refuse_in_demo(change)
        cfg, values = _model_changes(conn, inp)
        new, key = {**cfg, **values}, cfg["llm_api_key"]
        said, means = [], []
        for name, what in (("llm_base_url", "service address"), ("ollama_url", "Ollama address")):
            if name in values:
                was = shown_address(cfg[name], key) or "none"
                said.append(f"{what} {shown_address(values[name])}")
                means.append(f"The {what} becomes {shown_address(values[name])} (now {was}).")
        if "llm_provider" in values:
            said.append(f"use {_PROVIDER_WORDS[values['llm_provider']]}")
            means.append(f"Categorising uses {_PROVIDER_WORDS[values['llm_provider']]} "
                         f"(now {_PROVIDER_WORDS.get(cfg['llm_provider'], cfg['llm_provider'])}).")
        for name in ("llm_model", "ollama_model", "local_llm_model"):
            if name in values:
                said.append(f"model {in_summary(values[name])}")
        if "embedding_provider" in values:
            said.append(f"matching by {values['embedding_provider']}")
            means.append("Past transactions stop helping to categorise until matching memory is rebuilt.")
        means.append(where_text_goes(new))
        if _drops_key(cfg, values) and key:
            means.append("The saved API key is removed, because a key is only sent to the address it was saved "
                         "for. It cannot be brought back: enter it again in Settings.")
        elif key and new["llm_provider"] == "openai":
            means.append(f"The saved API key is sent to {shown_address(new['llm_base_url'], key)}.")
        change.summary = f"Change the model: {', '.join(said)}"
        change.consequence = " ".join(means)

    @staticmethod
    def perform(conn, inp, change) -> SetModel.Output:
        with replacing.one_replacement_at_a_time():
            _as_approved(conn, SetModel, inp, change)
            before = {key: getattr(settings, key) for key in KEY_FIRST}
            try:
                with write_transaction(conn):
                    _refuse_busy(conn)
                    cfg, values = _model_changes(conn, inp)
                    if drops := _drops_key(cfg, values):
                        # Stored empty, which also overrides a key from the environment at
                        # every start. set_llm_config takes it out of memory before the new
                        # address goes live, so no request under way can pair the two.
                        _set(conn, "llm_api_key", "")
                    set_llm_config(conn, values)
            except BaseException:
                # Nothing was saved, so memory is as it was too: the key last.
                for key in reversed(KEY_FIRST):
                    setattr(settings, key, before[key])
                raise
        new = {**cfg, **values}
        return SetModel.Output(
            provider=new["llm_provider"], matching_provider=new["embedding_provider"],
            key_removed=bool(drops and cfg["llm_api_key"]))


# --- access for assistants ---------------------------------------------------------------

_MODE_WORDS = {"off": "off", "read": "read only", "change": "read and change"}


def _who_of(origin_: str) -> str:
    return "the chat" if origin_ == "chat" else "connected assistants"


def _who(change) -> str:
    return _who_of("chat" if change.actor == "chat" else "mcp")


@action(name="set_assistant_access", effect="write",
        summary="Change what assistants may do: read, ask for changes, off, or what is made without asking",
        tier="access", destructive=True, idempotent=True)
class SetAssistantAccess:
    """Never a token: turning access on from off makes one, so it is done in the app."""

    outside = True

    class Input(ActionInput):
        mode: Literal["off", "read", "change"] | None = Field(
            None, description="Access over the connection. Give exactly one of mode, allow and revoke")
        allow: str | None = Field(
            None, max_length=100, description="The name of a change to make without asking from now on")
        revoke: str | None = Field(
            None, max_length=100, description="A permission's id from list_permissions, or all")

    class Output(BaseModel):
        mode: Literal["off", "read", "change"]

    @staticmethod
    def describe(conn, inp, change) -> None:
        refuse_in_demo(change)
        if sum(v is not None for v in (inp.mode, inp.allow, inp.revoke)) != 1:
            raise ActionError("invalid_input", "Give exactly one of mode, allow and revoke.")
        if inp.mode is not None:
            SetAssistantAccess._describe_mode(conn, inp.mode, change)
        elif inp.allow is not None:
            SetAssistantAccess._describe_allow(conn, inp.allow, change)
        else:
            SetAssistantAccess._describe_revoke(conn, inp.revoke, change)

    @staticmethod
    def _describe_mode(conn, mode, change) -> None:
        now = access.get_mode(conn)
        if mode == now:
            raise ActionError("conflict", f"Access is already {_MODE_WORDS[mode]}.")
        if now == "off":
            raise ActionError(
                "conflict", "Access is off. The person turns it on in Settings, which makes the token.")
        change.summary = f"Set access for assistants to {_MODE_WORDS[mode]} (now {_MODE_WORDS[now]})"
        change.consequence = {
            "off": "The token stops working at once and no assistant over the connection can read or ask for "
                   "anything. Turning it on again, in Settings, makes a new token.",
            "read": "Connected assistants can read everything in your records and can no longer ask for changes.",
            "change": "Connected assistants can ask for changes. Each one waits for you, unless it is of a kind "
                      "that is always allowed.",
        }[mode]

    @staticmethod
    def _describe_allow(conn, name, change) -> None:
        from finance_copilot.changes import permissions

        found = get_action(name)
        if not (found.effect == "write" and found.always and found.tier == "change" and not found.outside):
            raise ActionError("invalid_input", "That kind of change asks every time.")
        origin_ = permissions.origin_of(change.actor)
        if any(p["action"] == name and p["origin"] == origin_ and p["conversation_id"] is None
               for p in permissions.listed(conn)):
            raise ActionError("conflict", "That is already allowed.")
        change.summary = f"Always allow {_who(change)}: {found.summary}"
        change.consequence = (
            f"From now on {_who(change)} make this kind of change at once, without asking you, when it touches "
            "one payee and one person, group, rule, category or account at most. You can remove this in Settings.")

    @staticmethod
    def _describe_revoke(conn, which, change) -> None:
        from finance_copilot.changes import permissions

        there = permissions.listed(conn)
        if which == "all":
            if not there:
                raise ActionError("conflict", "Nothing is always allowed.")
            whose = " and ".join(sorted({_who_of(p["origin"]) for p in there}))
            change.summary = f"Remove all {count(len(there), 'permission')} of {whose} to change without asking"
        else:
            found = next((p for p in there if p["id"] == which), None)
            if found is None:
                raise ActionError("not_found", "There is no permission with that id. list_permissions has them.")
            change.summary = f"Stop always allowing {_who_of(found['origin'])}: {found['summary']}"
        change.consequence = "Those changes wait for your approval again."

    @staticmethod
    def perform(conn, inp, change) -> SetAssistantAccess.Output:
        from finance_copilot.changes import permissions

        with replacing.one_replacement_at_a_time():
            _as_approved(conn, SetAssistantAccess, inp, change)
            if inp.mode is not None:
                access.set_mode(conn, inp.mode)  # a token is made only from off, refused above
            elif inp.allow is not None:
                with write_transaction(conn):
                    permissions.grant(conn, inp.allow, permissions.origin_of(change.actor), None)
            elif inp.revoke == "all":
                permissions.revoke_all(conn)
            else:
                permissions.revoke(conn, inp.revoke)
        return SetAssistantAccess.Output(mode=access.get_mode(conn))
