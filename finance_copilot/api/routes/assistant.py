"""Settings > Assistant: whether assistants may connect, and the token they need."""
from __future__ import annotations

import http.client
import ipaddress
import json
import secrets
import sqlite3
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel

from finance_copilot.actions.errors import ActionError
from finance_copilot.api.deps import get_db
from finance_copilot.api.own_page import require_own_page
from finance_copilot.api.replacing import one_replacement_at_a_time
from finance_copilot.assistant import access, server
from finance_copilot.config import settings

router = APIRouter()


class ModeChange(BaseModel):
    mode: Literal["off", "read", "change"]


# Told apart from any other program on the port by this, made anew each time the app starts.
_INSTANCE = secrets.token_hex(16)
_INSTANCE_PATH = "/api/assistant/instance"


def _listening(request: Request) -> tuple[str, int | None]:
    """The address and port of the server's own socket that this request came in on."""
    return tuple(request.scope.get("server") or ("", None))


def _is_this_app(address: str, port: int) -> bool:
    """Whether this very process answers at address:port. Nothing secret is sent."""
    connection = http.client.HTTPConnection(address.strip("[]"), port, timeout=1)
    try:
        connection.request("GET", _INSTANCE_PATH)
        return json.loads(connection.getresponse().read(200)).get("instance") == _INSTANCE
    except (OSError, ValueError, AttributeError, http.client.HTTPException):
        return False
    finally:
        connection.close()


def _loopback_address(listening: tuple[str, int | None]) -> str | None:
    """The host to give an assistant ("127.0.0.1" or "[::1]"), None when the server cannot
    be reached from this computer by either.

    The app is not told what it was bound to. But a request that came in on a loopback
    address shows the server listens there. One that came in on a network address shows
    nothing about loopback (bound to every address, or to that one alone), so the app
    asks itself there."""
    host, port = listening
    if not port:
        return None
    # A real server reports addresses; only an in-process client reports the name.
    if host == "localhost":
        return "127.0.0.1"
    try:
        address = ipaddress.ip_address(host)
    except ValueError:
        address = None
    if address is not None:
        address = getattr(address, "ipv4_mapped", None) or address
        if str(address) == "127.0.0.1":
            return "127.0.0.1"
        if str(address) == "::1":
            return "[::1]"
    for name in ("127.0.0.1", "[::1]"):
        if _is_this_app(name, port):
            return name
    return None


def _availability(request: Request) -> tuple[str | None, str | None]:
    """(address, None), or (None, why assistants cannot connect)."""
    if settings.demo_mode:
        return None, "The demo does not connect to assistants."
    if not server.installed():
        return None, "Assistants cannot connect here: a part they need is not installed for this version of Python."
    listening = _listening(request)
    host = _loopback_address(listening)
    if host is None:
        return None, (
            "Assistants connect from this computer only, and Finance Copilot is not listening "
            "there. Start it on 127.0.0.1 to use them."
        )
    return f"http://{host}:{listening[1]}{server.PATH}", None


def _status(request: Request, conn: sqlite3.Connection, availability=None) -> dict:
    address, reason = availability or _availability(request)
    return {
        "mode": access.get_mode(conn),
        "has_token": access.has_token(conn),
        "address": address,
        "available": reason is None,
        "unavailable_reason": reason,
    }


@router.get("/instance")
async def get_instance():
    """For `_is_this_app`. Open without the API token (main.py), so none has to be sent to
    whatever answers on the port."""
    return {"instance": _INSTANCE}


@router.get("")
def get_assistant(request: Request, conn: sqlite3.Connection = Depends(get_db)):
    return _status(request, conn)


@router.put("/mode", dependencies=[Depends(require_own_page)])
def set_assistant_mode(body: ModeChange, request: Request, conn: sqlite3.Connection = Depends(get_db)):
    """`token` is the new token when this turns access on, else null. It is not stored and
    cannot be read again."""
    availability = _availability(request)
    if body.mode != "off" and availability[1]:
        raise HTTPException(status_code=409, detail=availability[1])
    # Takes turns with a restore, which puts back the access it found.
    with one_replacement_at_a_time():
        token = access.set_mode(conn, body.mode)
    return {**_status(request, conn, availability), "token": token}


@router.post("/token", dependencies=[Depends(require_own_page)])
def replace_assistant_token(request: Request, conn: sqlite3.Connection = Depends(get_db)):
    with one_replacement_at_a_time():
        try:
            token = access.new_token(conn)
        except ActionError as e:
            raise HTTPException(status_code=409, detail=e.message) from None
    return {**_status(request, conn), "token": token}
