"""own_page: for the routes only the app's own page may use, such as approving a change or
letting an assistant in.

A browser names the page a request comes from in Origin, and it cannot be forged by the
page. It has to be the address the request was sent to (no other web page, and no other
server on this computer), and that address has to be localhost or an IP address (a name
that was made to resolve here, DNS rebinding, is neither). A program that sends no Origin,
such as curl run by an agent, is refused too. One that forges headers or opens the file is
not stopped by this, and nothing at this level could.

With the app's API token set and given, the token is the proof and no Origin is needed.
"""
from __future__ import annotations

import ipaddress
import re
import secrets

from fastapi import HTTPException, Request

from finance_copilot.config import settings

_HOST = re.compile(r"(\[(?P<v6>[0-9a-fA-F:.]+)\]|(?P<name>[A-Za-z0-9.-]+))(:[0-9]{1,5})?")


def own_page(request: Request) -> None:
    """A FastAPI dependency: 403 unless the request is the app's own page's."""
    if _gives_api_token(request) or _same_origin(request):
        return
    raise HTTPException(status_code=403, detail="This can only be done in the app itself.")


def _gives_api_token(request: Request) -> bool:
    if not settings.api_token:
        return False
    given = request.headers.get("authorization", "")
    given = given[7:].strip() if given.lower().startswith("bearer ") else request.headers.get("x-api-token", "")
    return secrets.compare_digest(given.encode(), settings.api_token.encode())


def _same_origin(request: Request) -> bool:
    hosts = request.headers.getlist("host")
    origins = request.headers.getlist("origin")
    if len(hosts) != 1 or len(origins) != 1:
        return False
    host = hosts[0].lower()
    if origins[0].lower() not in (f"http://{host}", f"https://{host}"):
        return False
    found = _HOST.fullmatch(host)
    if found is None:
        return False
    if found["name"] == "localhost":
        return True
    try:
        ipaddress.ip_address(found["v6"] or found["name"])
    except ValueError:
        return False
    return True
