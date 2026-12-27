"""Ask Solon: its status and settings, the model check, and conversations, answered as
server-sent events."""
from __future__ import annotations

import asyncio
import json
import queue
import sqlite3
import time
from collections.abc import AsyncIterator
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field, field_validator, model_validator

from finance_copilot.actions import ActionError
from finance_copilot.api.deps import get_db
from finance_copilot.chat import asked, check, measure, questions, store, turn
from finance_copilot.chat.providers import current_provider
from finance_copilot.db.queries.app_settings import get_dev_mode

router = APIRouter()

_KEEP_ALIVE_S = 4.0  # a line at least every 5 seconds
_POLL_S = 0.02
_BUSY = "Your data is busy. Try again in a moment."


@router.get("/status")
def get_status(conn: sqlite3.Connection = Depends(get_db)):
    return check.status(conn)


@router.post("/check", status_code=202)
def start_check(conn: sqlite3.Connection = Depends(get_db)):
    try:
        check.start()
    except check.CannotCheck as e:
        raise HTTPException(status_code=409, detail=str(e)) from None
    return check.status(conn)


@router.delete("/check")
def stop_check(conn: sqlite3.Connection = Depends(get_db)):
    check.stop()
    return check.status(conn)


class Settings(BaseModel):
    hide_amounts: bool | None = None
    save: bool | None = None
    agree: bool | None = None
    only_answers: bool | None = None


@router.put("/settings")
def put_settings(body: Settings, conn: sqlite3.Connection = Depends(get_db)):
    check.change_settings(conn, hide=body.hide_amounts, keep=body.save, agree=bool(body.agree),
                          only_answers=body.only_answers)
    return check.status(conn)


# --- conversations -----------------------------------------------------------------------


class Mode(BaseModel):
    mode: Literal["ask", "answer"]


def _found(conn: sqlite3.Connection, conversation_id: str) -> tuple[dict, list[dict]]:
    found = store.get(conn, conversation_id)
    if found is None:
        raise HTTPException(status_code=404, detail="That conversation isn't there any more.")
    return found


def _shown(conn: sqlite3.Connection, conversation_id: str) -> dict:
    # Read first: a turn that ends in between is seen as running with its answer there, and
    # never as ended with it missing.
    running = turn.running(conversation_id)
    conversation, messages = _found(conn, conversation_id)
    dev = get_dev_mode(conn)
    return {**{k: conversation[k] for k in ("id", "title", "mode")},
            "messages": [{**turn.message(m), **measure.kept(m, dev)} for m in messages],
            "running": running, "go_on": asked.to_go_on_from(conn, messages)}


@router.get("/conversations")
def list_conversations(conn: sqlite3.Connection = Depends(get_db)):
    return store.listing(conn)


@router.post("/conversations")
def new_conversation(body: Mode, conn: sqlite3.Connection = Depends(get_db)):
    return _shown(conn, store.create(conn, body.mode, save=check.save(conn)))


def _delete(conn: sqlite3.Connection, conversation_id: str | None = None) -> dict:
    try:
        # What it allowed and asked for goes first: if that cannot be, nothing is deleted.
        asked.drop(conn, conversation_id)
        deleted = store.delete(conn, conversation_id)
        asked.drop(conn, conversation_id)  # what a turn still ending asked for meanwhile
    except sqlite3.OperationalError:
        raise HTTPException(status_code=409, detail=_BUSY) from None
    except ActionError as e:
        raise HTTPException(status_code=409, detail=e.message) from None
    return {"deleted": deleted}


@router.delete("/conversations")
def delete_conversations(conn: sqlite3.Connection = Depends(get_db)):
    turn.stop()
    return _delete(conn)


@router.get("/conversations/{conversation_id}")
def get_conversation(conversation_id: str, conn: sqlite3.Connection = Depends(get_db)):
    return _shown(conn, conversation_id)


@router.get("/conversations/{conversation_id}/questions/{block_id}")
def get_questions(conversation_id: str, block_id: str, conn: sqlite3.Connection = Depends(get_db)):
    _, messages = _found(conn, conversation_id)
    block = questions.block_of(messages, block_id)
    if block is None:
        raise HTTPException(status_code=404, detail="Those questions aren't there any more.")
    return questions.questions(conn, block["transaction_ids"])


@router.patch("/conversations/{conversation_id}")
def change_conversation(conversation_id: str, body: Mode, conn: sqlite3.Connection = Depends(get_db)):
    _found(conn, conversation_id)
    store.set_mode(conn, conversation_id, body.mode)
    return _shown(conn, conversation_id)


@router.delete("/conversations/{conversation_id}")
def delete_conversation(conversation_id: str, conn: sqlite3.Connection = Depends(get_db)):
    _found(conn, conversation_id)
    turn.stop(conversation_id)
    return _delete(conn, conversation_id)


class Question(BaseModel):
    """A question, or `retry`: the last one asked again, or `after`: a change approved.
    With no `mode` the app's "Only answers" setting holds, and the conversation's mode."""

    text: str | None = Field(None, min_length=1, max_length=4000)
    retry: bool = False
    after: str | None = Field(None, min_length=1, max_length=64)
    mode: Literal["ask", "answer"] | None = None

    @field_validator("text")
    @classmethod
    def _says_something(cls, text: str | None) -> str | None:
        if text is not None and not text.strip():
            raise ValueError("Type a question.")
        return text

    @model_validator(mode="after")
    def _one_of_the_three(self) -> Question:
        if sum((self.text is not None, self.retry, self.after is not None)) != 1:
            raise ValueError("Send a question, ask for the last one again, or go on after a change.")
        return self


@router.post("/conversations/{conversation_id}/messages")
def ask(conversation_id: str, body: Question, request: Request, conn: sqlite3.Connection = Depends(get_db)):
    _found(conn, conversation_id)
    now = check.status(conn)
    if now["state"] != "ready":
        raise HTTPException(status_code=409, detail=now["reason"])
    provider = current_provider()
    # Asked of the provider itself: a local Ollama can run a model elsewhere.
    hosted = provider.hosted
    try:
        if hosted and not now["hosted"]:
            raise HTTPException(status_code=409, detail=check.out_of_date(conn))
        if hosted and (host := check.host_of(provider)) not in check.agreed(conn):
            raise HTTPException(status_code=409, detail=f"Agree to send your questions to {host} first.")
        started = turn.begin(
            conn, conversation_id, body.text, provider, save=check.save(conn),
            hide=hosted and check.hide_amounts(conn), after=body.after, mode=body.mode)
    except turn.Busy as e:
        raise HTTPException(status_code=409, detail=str(e)) from None
    except store.Replaced:
        raise HTTPException(status_code=409, detail=turn.STOPPED["replaced"]) from None
    except sqlite3.OperationalError:
        raise HTTPException(status_code=409, detail=_BUSY) from None
    return _Answer(request, started)


class _Answer(StreamingResponse):
    """The turn's events, and its stop however the request ends. One closed while words are
    being sent leaves the generator waiting at its `yield`, where nothing in it runs until
    Python collects it: the stop cannot be its own."""

    def __init__(self, request: Request, started: turn.Turn):
        super().__init__(_events(request, started), media_type="text/event-stream",
                         headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no"})
        self._started = started

    async def __call__(self, scope, receive, send) -> None:
        try:
            await super().__call__(scope, receive, send)
        finally:
            self._started.cancel.set()  # nothing to stop once the turn has ended


async def _events(request: Request, started: turn.Turn) -> AsyncIterator[str]:
    """The turn's events as they come. They end when the person closes the request."""
    sent = time.monotonic()
    while True:
        try:
            event = started.events.get_nowait()
        except queue.Empty:
            if await request.is_disconnected():
                return
            if time.monotonic() - sent >= _KEEP_ALIVE_S:
                sent = time.monotonic()
                yield ": keep-alive\n\n"
            await asyncio.sleep(_POLL_S)
            continue
        if event is None:
            return
        sent = time.monotonic()
        name, data = event
        yield f"event: {name}\ndata: {json.dumps(data, ensure_ascii=False)}\n\n"
