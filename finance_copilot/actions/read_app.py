"""Reads about the app: how a change stands, a job's progress, the settings, restore
points, what is always allowed, and a link to a screen.

None of them returns the model's API key, the token or its hash, and no error text a
provider or a file wrote."""
from __future__ import annotations

import json
import sqlite3
from collections.abc import Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from typing import Literal

from pydantic import BaseModel, Field

from finance_copilot.actions.errors import ActionError
from finance_copilot.actions.filters import Text, TransactionFilter, ledger_link
from finance_copilot.actions.registry import FACT_LENGTH, ActionInput, action, clean_text
from finance_copilot.actions.results import Result, UtcTime, capped
from finance_copilot.assistant import access
from finance_copilot.db.queries.app_settings import (
    get_confidence_threshold,
    get_dev_mode,
    get_llm_config,
)
from finance_copilot.db.restore_points import list_restore_points
from finance_copilot.model_config import shown_address

_asking: ContextVar[str | None] = ContextVar("fc_asking", default=None)


@contextmanager
def asking_as(origin: str) -> Iterator[None]:
    """Who the reads inside are for: a change is told only to the front door that asked."""
    token = _asking.set(origin)
    try:
        yield
    finally:
        _asking.reset(token)


class NoRows(BaseModel):
    pass


# --- changes -----------------------------------------------------------------------------

_NEXT = {
    "waiting": "Still waiting for the person in Finance Copilot. Check again later. Do not ask for it again.",
    "applied": "It was made.",
    "undone": "It was made and then undone. Do not make it again unless the person tells you to.",
    "declined": "The person declined it. Do not ask again unless they tell you to.",
    "lapsed": "Nobody answered in time, so it lapsed. Ask again only if it is still wanted.",
    "stale": "What it would change had changed, so nothing was written. Look again, then ask again.",
    "partly": "It was made, except for the transactions in left_out, which the person took out. Do not ask for "
              "those again unless they tell you to.",
    "failed": "It did not go through. Read the reason and check how things stand before asking again.",
}


class ChangeFacts(BaseModel):
    change_id: str
    status: Literal["waiting", "applied", "undone", "declined", "lapsed", "stale", "failed"]
    summary: str
    consequence: str | None
    reason: str | None = Field(description="Why it was not made")
    result: dict | None = Field(description="What the change answered, such as the id of what it made")
    left_out: list[str] = Field(description="Transactions the person took out before approving")
    next: str = Field(description="What to do now")


@action(name="get_change", effect="read", summary="How a change you asked for stands")
class GetChange:
    class Input(ActionInput):
        id: Text = Field(description="The change_id a change answered with")

    Output = Result[ChangeFacts, NoRows]

    @staticmethod
    def run(conn: sqlite3.Connection, inp: Input) -> Output:
        from finance_copilot.changes.view import as_request, outcome

        origin = _asking.get()
        if origin is None:
            raise ActionError("not_found", "There is no such change.")
        try:
            found = outcome(conn, inp.id, origin)
        except ActionError as e:
            if e.code != "not_found":
                raise
            raise ActionError(
                "not_found",
                "There is no such change. The record of one that ended without being made is removed after a day.",
            ) from None
        status = found["status"]
        if status not in ("applied", "undone"):  # not made, so worded as what was asked
            found["summary"] = found["request"] or as_request(found["summary"])
        return GetChange.Output(
            facts=ChangeFacts(**found, next=_NEXT["partly" if status == "applied" and found["left_out"] else status]),
            rows=[], link="#/settings/changes" if status in ("applied", "undone") else None)


# --- jobs --------------------------------------------------------------------------------


class JobFacts(BaseModel):
    id: str
    kind: Literal["sorting", "matching", "model_download"]
    status: Literal["queued", "running", "completed", "failed"]
    processed: int
    total: int
    counts: dict[str, int] = Field(description="What a finished job did")
    problem: str | None


_KINDS = {"annotate": "sorting", "reembed": "matching", "model_download": "model_download"}


@action(name="get_job", effect="read", summary="Progress of a job: categorising, or rebuilding matching memory")
class GetJob:
    class Input(ActionInput):
        id: Text = Field(description="The job_id a change's result holds")

    Output = Result[JobFacts, NoRows]

    @staticmethod
    def run(conn: sqlite3.Connection, inp: Input) -> Output:
        row = conn.execute("SELECT * FROM annotation_jobs WHERE id = ?", (inp.id,)).fetchone()
        if row is None:
            raise ActionError("not_found", "There is no job with that id.")
        result = json.loads(row["result"]) if row["result"] else {}
        # A job's error and a result's texts can quote a provider or a file, so only numbers leave.
        counts = {k: v for k, v in result.items() if type(v) is int}
        problem = None
        if row["status"] == "failed":
            problem = "It stopped with an error. The app shows what happened."
        return GetJob.Output(
            facts=JobFacts(
                id=row["id"], kind=_KINDS[row["kind"]], status=row["status"], processed=row["processed"] or 0,
                total=row["total"] or 0, counts=counts, problem=problem),
            rows=[], link="#/statements")


# --- settings ----------------------------------------------------------------------------


class SettingsFacts(BaseModel):
    confidence_percent: int = Field(description="Guesses less sure than this wait to be checked, in whole percents")
    developer_mode: bool
    model_provider: str
    model: str
    model_address: str = Field(description="Empty when the model is built in or off")
    model_key_saved: bool = Field(description="Whether an API key is saved. It is never read out")
    matching_provider: str
    assistant_access: Literal["off", "read", "change"]


_MODEL_KEY = {"openai": "llm_model", "ollama": "ollama_model", "local": "local_llm_model"}
_ADDRESS_KEY = {"openai": "llm_base_url", "ollama": "ollama_url"}


@action(name="get_settings", effect="read", summary="The settings: when to ask, the model, matching and access")
class GetSettings:
    class Input(ActionInput):
        pass

    Output = Result[SettingsFacts, NoRows]

    @staticmethod
    def run(conn: sqlite3.Connection, inp: Input) -> Output:
        cfg = get_llm_config(conn, include_secret=True)
        key, provider = cfg.pop("llm_api_key", ""), cfg["llm_provider"]
        model = cfg[_MODEL_KEY[provider]] if provider in _MODEL_KEY else ""
        address = cfg[_ADDRESS_KEY[provider]] if provider in _ADDRESS_KEY else ""
        return GetSettings.Output(
            facts=SettingsFacts(
                confidence_percent=round(get_confidence_threshold(conn) * 100), developer_mode=get_dev_mode(conn),
                model_provider=provider, model=model.replace(key, "...") if key else model,
                model_address=shown_address(address, key), model_key_saved=bool(key),
                matching_provider=cfg["embedding_provider"], assistant_access=access.get_mode(conn)),
            rows=[], link="#/settings/categorising")


# --- restore points and permissions ------------------------------------------------------


class Count(BaseModel):
    count: int


class RestorePointRow(BaseModel):
    id: str
    saved_at: UtcTime
    label: str
    statements: int
    transactions: int


@action(name="list_restore_points", effect="read", summary="The saved copies of the records that can be gone back to")
class ListRestorePoints:
    class Input(ActionInput):
        pass

    Output = Result[Count, RestorePointRow]

    @staticmethod
    def run(conn: sqlite3.Connection, inp: Input) -> Output:
        rows = [
            RestorePointRow(
                id=p["id"], saved_at=p["created_at"], label=clean_text(p["label"], FACT_LENGTH),
                statements=p["statements"], transactions=p["payments"])
            for p in list_restore_points()
        ]
        return ListRestorePoints.Output(facts=Count(count=len(rows)), **capped(rows), link="#/settings/data")


class PermissionRow(BaseModel):
    id: str
    action: str
    summary: str
    covers: str = Field(description="The one payee, person, group or other thing it is for")
    asked_by: Literal["assistants", "chat"]
    created_at: UtcTime
    last_used_at: UtcTime | None


@action(name="list_permissions", effect="read", summary="What is always allowed: each is one kind of change to one payee or thing, made without asking")
class ListPermissions:
    class Input(ActionInput):
        pass

    Output = Result[Count, PermissionRow]

    @staticmethod
    def run(conn: sqlite3.Connection, inp: Input) -> Output:
        from finance_copilot.changes.permissions import listed

        rows = [
            PermissionRow(
                id=p["id"], action=p["action"], summary=p["summary"], covers=p["covers"],
                asked_by="chat" if p["origin"] == "chat" else "assistants",
                created_at=p["created_at"], last_used_at=p["last_used_at"])
            for p in listed(conn)
        ]
        return ListPermissions.Output(facts=Count(count=len(rows)), **capped(rows), link="#/settings/assistant")


# --- screens -----------------------------------------------------------------------------

View = Literal[
    "month", "money_map", "year", "transactions", "check", "people", "groups", "statements", "add", "settings",
    "categories", "rules", "changes", "data", "assistant",
]
_SCREENS = {
    "check": "#/check", "people": "#/people", "groups": "#/people/groups", "statements": "#/statements",
    "add": "#/add", "settings": "#/settings", "categories": "#/settings/categories", "rules": "#/settings/rules",
    "changes": "#/settings/changes", "data": "#/settings/data", "assistant": "#/settings/assistant",
}


class ShowFacts(BaseModel):
    view: str


@action(name="show", effect="read", summary="A link to a screen of the app, for the person to open")
class Show:
    class Input(ActionInput):
        view: View = Field(description="Which screen")
        filter: TransactionFilter | None = Field(
            None, description="For transactions: which ones. For month, money_map and year: its period")

    Output = Result[ShowFacts, NoRows]

    @staticmethod
    def run(conn: sqlite3.Connection, inp: Input) -> Output:
        wanted, omits = inp.filter, []
        period = wanted.period if wanted else None
        if inp.view == "transactions":
            link, omits = ledger_link(conn, wanted or TransactionFilter())
        elif inp.view in ("month", "money_map"):
            month = period.as_month() if period else None
            base = "#/month" if inp.view == "month" else "#/money-map"
            link = f"{base}/{month}" if month else base
            if wanted and (not month or wanted.model_fields_set - {"period"}):
                omits = ["filter"]
        elif inp.view == "year":
            year = period.financial_year if period else None
            link = f"#/money-map/year/{year}-{(year + 1) % 100:02d}" if year else "#/money-map/year"
            if wanted and (not year or wanted.model_fields_set - {"period"}):
                omits = ["filter"]
        else:
            link, omits = _SCREENS[inp.view], ["filter"] if wanted else []
        return Show.Output(facts=ShowFacts(view=inp.view), rows=[], link=link, link_omits=omits)
