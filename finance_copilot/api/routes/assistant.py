"""Settings > Assistant: whether assistants may connect, and the token they need."""
from __future__ import annotations

import ipaddress
import sqlite3
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel

from finance_copilot.actions.errors import ActionError
from finance_copilot.api.deps import get_db
from finance_copilot.api.own_page import require_own_page
from finance_copilot.assistant import access, server
from finance_copilot.changes.replacing import one_replacement_at_a_time
from finance_copilot.config import settings

router = APIRouter()


class ModeChange(BaseModel):
    mode: Literal["off", "read", "change"]


_ELSEWHERE = "To connect an assistant, open Finance Copilot on this computer, at 127.0.0.1 or localhost."


def _loopback_host(reached_at: str) -> str | None:
    """The host to give an assistant for a request that came in on this address of the
    server's own, None when that address is not loopback."""
    # A real server reports addresses; only an in-process client reports the name.
    if reached_at == "localhost":
        return "127.0.0.1"
    try:
        address = ipaddress.ip_address(reached_at)
    except ValueError:
        return None
    address = str(getattr(address, "ipv4_mapped", None) or address)
    return {"127.0.0.1": "127.0.0.1", "::1": "[::1]"}.get(address)


def _availability(request: Request) -> tuple[str | None, str | None]:
    """(address, None), or (None, why assistants cannot be connected from here).

    The address is that of the socket this request came in on, so it is one the server
    answers on. A page opened over the network gets none, and so no token either."""
    if settings.demo_mode:
        return None, "The demo does not connect to assistants."
    if not server.installed():
        return None, "Assistants cannot connect here: a part they need is not installed for this version of Python."
    reached_at, port = request.scope.get("server") or ("", None)
    host = _loopback_host(reached_at)
    if host is None or not port or server.passed_on(request.headers.keys()):
        return None, _ELSEWHERE
    return f"http://{host}:{port}{server.PATH}", None


def _status(request: Request, conn: sqlite3.Connection) -> dict:
    address, reason = _availability(request)
    return {
        "mode": access.get_mode(conn),
        "has_token": access.has_token(conn),
        "address": address,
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
    if body.mode != "off" and (reason := _availability(request)[1]):
        raise HTTPException(status_code=409, detail=reason)
    # Takes turns with a restore, which puts back the access it found.
    with one_replacement_at_a_time():
        token = access.set_mode(conn, body.mode)
    return {**_status(request, conn), "token": token}


@router.post("/token", dependencies=[Depends(require_own_page)])
def replace_assistant_token(request: Request, conn: sqlite3.Connection = Depends(get_db)):
    if reason := _availability(request)[1]:
        raise HTTPException(status_code=409, detail=reason)
    with one_replacement_at_a_time():
        try:
            token = access.new_token(conn)
        except ActionError as e:
            raise HTTPException(status_code=409, detail=e.message) from None
    return {**_status(request, conn), "token": token}
