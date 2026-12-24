"""Approving, and changing what an assistant may do, is for the app's own page.

A request counts as the page's when its `Origin` is the address it was sent to (`Host`) and
that address is `localhost` or an IP address: another web page has another origin, and one
that points its own name at this machine (DNS rebinding) has a name in `Host`. A program
that just calls the API sends no `Origin`. With the app's API token set, giving it is enough.

This does not stop a program on this machine that forges headers or opens the ledger file.
"""
from __future__ import annotations

import ipaddress
import secrets
from urllib.parse import urlsplit

from fastapi import HTTPException, Request

from finance_copilot.config import settings

REFUSED = "Do this in Finance Copilot itself."


def require_own_page(request: Request) -> None:
    """A route dependency: 403 for anything but the app's own page."""
    if _gave_token(request) or _own_origin(request):
        return
    raise HTTPException(status_code=403, detail=REFUSED)


def _gave_token(request: Request) -> bool:
    token = settings.api_token
    if not token:
        return False
    auth = request.headers.get("authorization", "")
    given = auth[7:].strip() if auth.lower().startswith("bearer ") else request.headers.get("x-api-token") or ""
    return secrets.compare_digest(given.encode(), token.encode())


def _own_origin(request: Request) -> bool:
    origin, host = request.headers.get("origin"), request.headers.get("host")
    if not origin or not host:
        return False
    try:
        parts = urlsplit(origin)
        if parts.scheme not in ("http", "https") or parts.netloc.lower() != host.lower():
            return False
        name = parts.hostname
        if name != "localhost":
            ipaddress.ip_address(name or "")
    except ValueError:
        return False
    return True
