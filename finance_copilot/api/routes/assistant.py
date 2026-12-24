"""Settings > Assistant: whether assistants may connect, and the token they need."""
from __future__ import annotations

import sqlite3
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel

from finance_copilot.actions.errors import ActionError
from finance_copilot.api.deps import get_db
from finance_copilot.api.own_page import require_own_page
from finance_copilot.api.routes.data import _one_replacement_at_a_time
from finance_copilot.assistant import access, server
from finance_copilot.config import settings

router = APIRouter()


class ModeChange(BaseModel):
    mode: Literal["off", "read", "change"]


def _unavailable() -> str | None:
    if settings.demo_mode:
        return "The demo does not connect to assistants."
    if not server.installed():
        return "Assistants cannot connect here: a part they need is not installed for this version of Python."
    return None


def _status(request: Request, conn: sqlite3.Connection) -> dict:
    # The port of the socket this request came in on, which is the one the app is really on.
    listening = request.scope.get("server")
    port = listening[1] if listening and listening[1] else 80
    reason = _unavailable()
    return {
        "mode": access.get_mode(conn),
        "has_token": access.has_token(conn),
        "address": f"http://127.0.0.1:{port}{server.PATH}",
        "available": reason is None,
        "unavailable_reason": reason,
    }


@router.get("")
def get_assistant(request: Request, conn: sqlite3.Connection = Depends(get_db)):
    return _status(request, conn)


@router.put("/mode", dependencies=[Depends(require_own_page)])
def set_assistant_mode(body: ModeChange, request: Request, conn: sqlite3.Connection = Depends(get_db)):
    """`token` is the new token when this turns access on, else null. It is not stored and
    cannot be read again."""
    if body.mode != "off" and (reason := _unavailable()):
        raise HTTPException(status_code=409, detail=reason)
    # Takes turns with a restore, which puts back the access it found.
    with _one_replacement_at_a_time():
        token = access.set_mode(conn, body.mode)
    return {**_status(request, conn), "token": token}


@router.post("/token", dependencies=[Depends(require_own_page)])
def replace_assistant_token(request: Request, conn: sqlite3.Connection = Depends(get_db)):
    with _one_replacement_at_a_time():
        try:
            token = access.new_token(conn)
        except ActionError as e:
            raise HTTPException(status_code=409, detail=e.message) from None
    return {**_status(request, conn), "token": token}
