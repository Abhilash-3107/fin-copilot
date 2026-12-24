"""Which requests come from the app itself, read off `Host` and `Origin`.

Two rules, the second stricter than the first:

- Everything under `/api` (`refusal`): a write sent by another web page is refused, and so
  is any request addressed to a name that could be a public domain, because a page that
  points its own name at this machine (DNS rebinding) is that name's own origin. A program
  that just calls the API sends no `Origin`.
- Approving, and changing what an assistant may do (`require_own_page`): only the app's own
  page, at `localhost` or an IP address, or whoever gives the app's API token.

Neither stops a program on this machine that forges headers or opens the ledger file.
"""
from __future__ import annotations

import ipaddress
import secrets
from urllib.parse import urlsplit

from fastapi import HTTPException, Request

from finance_copilot.config import settings

REFUSED = "Do this in Finance Copilot itself, opened at localhost or an IP address, or with the API token."
OTHER_PAGE = "Another web page sent this, so it was refused. Do it in Finance Copilot itself."
PUBLIC_NAME = "Open Finance Copilot at 127.0.0.1 or localhost, or set an API token."

_READS = ("GET", "HEAD", "OPTIONS")
_DEFAULT_PORTS = {"http": 80, "https": 443}


def refusal(request: Request) -> str | None:
    """Why this request to the API is refused, or None. Whoever gives the API token is no
    other page, whatever a proxy in front has done to `Host`."""
    if _gave_token(request):
        return None
    host = request.headers.get("host")
    # A browser always sends Host; without one there is no name to rebind.
    address = None if host is None else _host(host)
    if host is not None and (address is None or _could_be_public(address[0])):
        # The page asks this one first, without the token, to learn that it must ask for it.
        if not (address and settings.api_token and request.scope["path"] == "/api/health"):
            return PUBLIC_NAME
    if request.method in _READS:
        return None
    origin = request.headers.get("origin")
    if origin is None:
        return OTHER_PAGE if request.headers.get("sec-fetch-site") == "cross-site" else None
    return None if _same_address(origin, host or "") else OTHER_PAGE


def require_own_page(request: Request) -> None:
    """A route dependency: 403 for anything but the app's own page."""
    if _gave_token(request) or _own_origin(request):
        return
    raise HTTPException(status_code=403, detail=REFUSED)


def token_given(request: Request) -> str | None:
    auth = request.headers.get("authorization", "")
    return auth[7:].strip() if auth.lower().startswith("bearer ") else request.headers.get("x-api-token")


def _gave_token(request: Request) -> bool:
    token = settings.api_token
    return bool(token) and secrets.compare_digest((token_given(request) or "").encode(), token.encode())


def _host(value: str) -> tuple[str, int | None] | None:
    """(name, port) of a `Host` header; None when it is not a name and a port."""
    if any(c in value for c in "/\\?#@ \t"):
        return None
    try:
        parts = urlsplit(f"//{value}")
        return (parts.hostname, parts.port) if parts.hostname else None
    except ValueError:
        return None


def _same_address(origin: str, host: str) -> bool:
    """Is `origin` a web page at the address in `host`? The scheme is not compared: a proxy
    in front may speak TLS. A port left out is the origin's scheme's own."""
    address = _host(host)
    scheme, separator, rest = origin.partition("://")
    default = _DEFAULT_PORTS.get(scheme.lower())
    page = _host(rest) if separator and default else None
    if address is None or page is None:
        return False
    return page[0] == address[0] and (page[1] or default) == (address[1] or default)


def _is_ip(name: str) -> bool:
    try:
        ipaddress.ip_address(name)
    except ValueError:
        return False
    return True


def _could_be_public(name: str) -> bool:
    name = name.rstrip(".")
    return not (_is_ip(name) or "." not in name or name.endswith(".local"))


def _own_origin(request: Request) -> bool:
    origin, host = request.headers.get("origin"), request.headers.get("host")
    if not origin or not host or not _same_address(origin, host):
        return False
    name = _host(host)[0]
    return name == "localhost" or _is_ip(name)
