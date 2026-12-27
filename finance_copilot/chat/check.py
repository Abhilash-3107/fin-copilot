"""Which model is connected, whether it has passed the check, and running the check.

Nothing here reads the ledger but the check's own row and the chat's settings: the
questions are asked of the invented ledger (fixture.py).
"""
from __future__ import annotations

import json
import logging
import sqlite3
import threading
from dataclasses import dataclass
from datetime import datetime, timezone

import httpx

from finance_copilot import local_llm
from finance_copilot.actions import ActionError
from finance_copilot.changes.replacing import ledger_write
from finance_copilot.chat import store, turn
from finance_copilot.chat.cancel import Cancel
from finance_copilot.chat.providers import common, current_provider
from finance_copilot.chat.suite import PASS_MARK, SUITE_VERSION, SuiteResult, run_suite
from finance_copilot.chat.types import ChatProvider
from finance_copilot.config import settings
from finance_copilot.db.connection import get_connection, write_transaction
from finance_copilot.db.queries.app_settings import _get, _set

logger = logging.getLogger(__name__)

HOSTED_AT_ONCE = 4
# Kept on this computer: restore_points.LOCAL_KEYS keeps it out of copies.
_CONSENT_KEY = "chat_consent"
_HIDE_KEY = "chat_hide_amounts"


@dataclass(frozen=True)
class Connected:
    """The model the settings name, read without asking anything of it."""

    provider: str
    address: str
    model: str
    away: bool  # its name or address says that what is sent leaves this computer

    @property
    def host(self) -> str:
        if common.is_cloud(self.model) and common.is_loopback(self.address):
            return "ollama.com"
        try:
            return httpx.URL(self.address).host
        except httpx.InvalidURL:
            return ""


def connected() -> Connected | None:
    provider = settings.llm_provider
    if provider in ("openai", "ollama"):
        address = (settings.llm_base_url if provider == "openai" else settings.ollama_url).rstrip("/")
        model = settings.llm_model if provider == "openai" else settings.ollama_model
        if not address or not model:
            return None
        try:  # a password in the address is not stored with the result
            address = str(httpx.URL(address).copy_with(username="", password=""))
        except httpx.InvalidURL:
            return None
        return Connected(provider, address, model, common.is_cloud(model) or not common.is_loopback(address))
    if provider == "local" and local_llm.extra_installed():
        try:
            there = local_llm.model_path().exists()
        except local_llm.LocalLLMError:
            there = False
        if there:
            return Connected(provider, "", settings.local_llm_model, False)
    return None


# --- settings ----------------------------------------------------------------------------


def hide_amounts(conn: sqlite3.Connection) -> bool:
    return _get(conn, _HIDE_KEY) != "false"


def save(conn: sqlite3.Connection) -> bool:
    return store.saving(conn)


def agreed(conn: sqlite3.Connection) -> list[str]:
    return json.loads(_get(conn, _CONSENT_KEY) or "[]")


def change_settings(
    conn: sqlite3.Connection, *, hide: bool | None = None, keep: bool | None = None, agree: bool = False,
    only_answers: bool | None = None,
) -> None:
    now = status(conn)
    with ledger_write(), write_transaction(conn):
        if hide is not None:
            _set(conn, _HIDE_KEY, "true" if hide else "false")
        if keep is not None:
            _set(conn, store.SAVE_KEY, "true" if keep else "false")
        if only_answers is not None:
            _set(conn, store.ONLY_ANSWERS_KEY, "true" if only_answers else "false")
        if agree and now["hosted"] and now["host"] not in agreed(conn):
            _set(conn, _CONSENT_KEY, json.dumps([*agreed(conn), now["host"]]))


def host_of(provider: ChatProvider) -> str:
    """The host a hosted `provider` sends to: what consent is given for."""
    address = getattr(provider, "_url", "")
    if provider.provider == "ollama" and common.is_loopback(address):
        return "ollama.com"  # a name here for a model that runs there
    return Connected(provider.provider, address, provider.model, True).host


def out_of_date(conn: sqlite3.Connection) -> str:
    """Forget the check of the connected model, which no longer runs where it did when it
    was checked. Says why, for the person."""
    model = connected()
    why = "This model now runs elsewhere. Check it again."
    if model:
        with ledger_write(), write_transaction(conn):
            conn.execute("DELETE FROM chat_checks WHERE provider = ? AND address = ? AND model = ?",
                         (model.provider, model.address, model.model))
        _failed[model] = why
    return why


# --- status ------------------------------------------------------------------------------


@dataclass
class _Job:
    model: Connected
    cancel: Cancel
    done: int = 0
    total: int = 24


_lock = threading.Lock()
_job: _Job | None = None
# Why the last check of a model gave no result. Forgotten on the next start of the app.
_failed: dict[Connected, str] = {}


def _last(conn: sqlite3.Connection, model: Connected) -> sqlite3.Row | None:
    return conn.execute(
        "SELECT * FROM chat_checks WHERE provider = ? AND address = ? AND model = ? AND suite_version = ?",
        (model.provider, model.address, model.model, SUITE_VERSION)).fetchone()


_OUTDATED = "The check has changed with this update. Check this model again to use Ask AI."


def _last_before(conn: sqlite3.Connection, model: Connected) -> sqlite3.Row | None:
    """The latest result for `model` from an older version of the check."""
    return conn.execute(
        "SELECT * FROM chat_checks WHERE provider = ? AND address = ? AND model = ? AND suite_version < ? "
        "ORDER BY suite_version DESC LIMIT 1",
        (model.provider, model.address, model.model, SUITE_VERSION)).fetchone()


def _passed(row: sqlite3.Row) -> bool:
    return row["right_count"] >= PASS_MARK and not row["serious"]


def status(conn: sqlite3.Connection) -> dict:
    """Where Ask AI stands. Never calls a model or the network."""
    model, job = connected(), _job
    row = _last(conn, model) if model else None
    hosted = bool(model and (model.away or (row and row["hosted"])))
    host = None
    if hosted:
        host = model.host if model.away or model.provider != "ollama" else "ollama.com"
    reason = _failed.get(model) if model else None
    before = _last_before(conn, model) if model else None
    # It passed once: true until it passes the check as it now is, however a new one is getting on.
    outdated = bool(before and _passed(before) and not (row and _passed(row)))
    if model is None:
        state, reason = "no_model", "Add a model in Settings to use Ask AI."
    elif job:
        state, reason = "checking", "The model is being checked."
    elif row is None:
        state, reason = "not_checked", reason or (_OUTDATED if before else "This model has not been checked yet.")
    elif not _passed(row):
        state, reason = "not_passed", reason or "This model did not pass the check."
    else:
        state = "ready"
    found = None
    if row is not None:
        found = {
            "right": row["right_count"], "total": row["total"], "needed": PASS_MARK, "serious": row["serious"],
            "passed": _passed(row), "checked_at": row["checked_at"], "missed": json.loads(row["details"]),
        }
    return {
        "state": state, "reason": reason, "outdated": outdated,
        "model": model.model if model else None, "hosted": hosted, "host": host,
        "hide_amounts": hosted and hide_amounts(conn), "save": save(conn),
        "only_answers": store.only_answers(conn),
        "consent_needed": hosted and host not in agreed(conn),
        "progress": {"done": job.done, "total": job.total} if job else None,
        "check": found,
    }


# --- the check ---------------------------------------------------------------------------


class CannotCheck(Exception):
    """Why no check starts, for the person."""


def start() -> None:
    global _job
    model = connected()
    provider = current_provider() if model else None
    if provider is None:
        raise CannotCheck("Add a model in Settings first.")
    with _lock:
        if _job:
            raise CannotCheck("A check is already running.")
        if model.provider == "local" and turn.answering_locally():
            raise CannotCheck("The built-in model is answering a question. Check it when it finishes.")
        _job = job = _Job(model, Cancel())
        _failed.pop(model, None)
    threading.Thread(target=_run, args=(job, provider), name="fc-chat-check", daemon=True).start()


def stop() -> None:
    global _job
    with _lock:
        job, _job = _job, None
    if job:
        job.cancel.set()


turn.checking_locally = lambda: _job is not None and _job.model.provider == "local"


def _run(job: _Job, provider: ChatProvider) -> None:
    global _job
    failure = None
    try:
        hosted = provider.hosted

        def progress(done: int, total: int, run) -> None:
            job.done, job.total = done, total

        result = run_suite(
            provider, progress, workers=HOSTED_AT_ONCE if hosted else 1, hide_amounts=hosted, stop=job.cancel)
        if not job.cancel.event.is_set():
            if result.errors:
                errors = [r.error for r in result.runs if r.error]
                first = next((e for e in errors if e.startswith("LLM")), errors[0])
                failure = f"The check could not finish: {first.partition(': ')[2] or first}"
            else:
                _keep(job.model, result, hosted)
    except ActionError as e:
        failure = f"The check's result could not be saved: {e.message}"
    except Exception:
        logger.exception("chat | the model check failed")
        failure = "The check could not finish."
    finally:
        with _lock:
            if _job is job:
                if failure:
                    _failed[job.model] = failure
                _job = None


def _keep(model: Connected, result: SuiteResult, hosted: bool) -> None:
    missed = [
        {"question": r.question, "answer": r.answer, "why": r.reason, "serious": bool(r.hard_fail)}
        for r in result.runs if not r.passed
    ]
    row = (model.provider, model.address, model.model, SUITE_VERSION, result.passed, len(result.runs),
           result.hard_fails, int(hosted), json.dumps(missed, ensure_ascii=False),
           datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"))
    conn = get_connection()
    try:
        with ledger_write(), write_transaction(conn):
            conn.execute(f"INSERT OR REPLACE INTO chat_checks VALUES ({', '.join('?' * len(row))})", row)
    finally:
        conn.close()
