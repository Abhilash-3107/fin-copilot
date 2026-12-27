"""The endpoint at /mcp: a guard, and behind it the actions as MCP tools.

The guard runs before the SDK reads anything. It lets in only a program on this computer
that holds the token: not a web page (any Origin), not a name that resolves here (the Host
check, against DNS rebinding), not another machine, whatever address the app is bound to.

The `mcp` package is imported only once the app starts, so the app still runs where it
cannot be installed. Stateless with JSON answers: nothing depends on a session.
"""
from __future__ import annotations

import contextlib
import importlib.util
import ipaddress
import json
import logging
import re
from contextlib import closing
from functools import partial

from anyio import to_thread
from starlette.responses import JSONResponse
from starlette.routing import Route

from finance_copilot import actions, app_version
from finance_copilot.actions import agent
from finance_copilot.actions.errors import ActionError
from finance_copilot.assistant import access
from finance_copilot.assistant.conduct import CONDUCT
from finance_copilot.config import settings
from finance_copilot.db.connection import get_connection
from finance_copilot.prompts import load

logger = logging.getLogger(__name__)

PATH = "/mcp"
INSTRUCTIONS = load("assistant_instructions").format(conduct=CONDUCT)

_HOST = re.compile(r"(localhost|127\.0\.0\.1|\[::1\])(:[0-9]{1,5})?", re.IGNORECASE)
# A request carrying any of these, or any X-Forwarded-*, was passed on and is refused; no
# assistant sends one. Only X-Forwarded-For matters to the address check: it is the one
# uvicorn rewrites the client's address from, when it trusts the sender. The others are
# signs of a proxy. A proxy that adds none of them looks like a program on this computer.
_PASSED_ON = ("forwarded", "via", "x-real-ip")
# How an assistant names itself, in its client details or its user agent. The name is only
# a claim, shown to the person; nothing is decided on it.
_CLIENTS = (("claude-code", "Claude Code"), ("codex", "Codex"), ("cursor", "Cursor"))


def installed() -> bool:
    return importlib.util.find_spec("mcp") is not None


def _is_this_computer(client) -> bool:
    if not client:
        return False
    try:
        address = ipaddress.ip_address(client[0])
    except ValueError:
        return False
    return (getattr(address, "ipv4_mapped", None) or address).is_loopback


def passed_on(names) -> bool:
    """Whether a request with these header names (lower case) came through something that
    passes requests on, so it cannot be taken to be from this computer."""
    return any(name in _PASSED_ON or name.startswith("x-forwarded-") for name in names)


def _refusal(scope) -> tuple[int, str] | None:
    """(status, sentence) when the request must go no further."""
    if settings.demo_mode:
        return 403, "The demo does not connect to assistants."
    names = [name.decode("latin-1").lower() for name, _ in scope["headers"]]
    values: dict[str, list[str]] = {}
    for name, (_, value) in zip(names, scope["headers"], strict=True):
        values.setdefault(name, []).append(value.decode("latin-1"))
    if not _is_this_computer(scope.get("client")) or passed_on(names):
        return 403, "Only programs on this computer can connect."
    hosts = values.get("host", [])
    if len(hosts) != 1 or not _HOST.fullmatch(hosts[0]):
        return 403, "Connect to 127.0.0.1 or localhost."
    if "origin" in values:
        return 403, "Web pages cannot connect."
    with closing(get_connection()) as conn:
        return _access(conn, values.get("authorization", []))[1]


def _access(conn, given: list[str]) -> tuple[str, tuple[int, str] | None]:
    """(mode, refusal) for a request with these Authorization headers, as of now. The guard
    asks before the body is read, and each tool request asks again when it is run: the
    token may have been replaced, or access switched off, in between."""
    mode = access.get_mode(conn)
    if mode == "off":
        return mode, (403, "Access for assistants is off. It is turned on in the app's Settings.")
    scheme, _, token = (given[0] if len(given) == 1 else "").partition(" ")
    if scheme.lower() != "bearer" or not access.token_matches(conn, token):
        return mode, (401, "A valid token is needed. It is made in the app's Settings.")
    return mode, None


def _mode_now(conn, given: list[str]) -> str:
    mode, refused = _access(conn, given)
    if refused:
        raise ActionError("conflict", refused[1])
    return mode


class _Endpoint:
    """An ASGI app, so the route takes every method and each one meets the guard."""

    async def __call__(self, scope, receive, send):
        refused = await to_thread.run_sync(_refusal, scope)
        manager = getattr(scope["app"].state, "assistant", None)
        # POST is the whole transport here. Answered here because one version of the SDK
        # holds a GET open for ever.
        if refused is None and scope["method"] != "POST":
            refused = 405, "Only POST is served."
        if refused is None and manager is None:
            refused = 503, "Assistants cannot connect to this copy of Finance Copilot."
        if refused is None:
            await manager.handle_request(scope, receive, send)
            return
        status, detail = refused
        headers = {401: {"WWW-Authenticate": "Bearer"}, 405: {"Allow": "POST"}}.get(status)
        await JSONResponse({"detail": detail}, status_code=status, headers=headers)(scope, receive, send)


def mount(app) -> None:
    """Add /mcp as an exact route. It has to come before the page route."""
    app.router.routes.append(Route(PATH, _Endpoint()))


@contextlib.asynccontextmanager
async def running(app):
    """The endpoint's life, inside the app's lifespan: the SDK's manager runs once."""
    if not installed():
        logger.warning("the mcp package is not installed, so assistants cannot connect")
        yield
        return
    manager = _build()
    async with manager.run():
        app.state.assistant = manager
        try:
            yield
        finally:
            app.state.assistant = None


def _mode(given: list[str]) -> str:
    with closing(get_connection()) as conn:
        return _mode_now(conn, given)


def _call(name: str, arguments: dict | None, actor: str, given: list[str]) -> dict:
    with closing(get_connection()) as conn:
        mode = _mode_now(conn, given)
        # Refused here, not only left out of the list: a client can call any name.
        if mode != "change" and actions.get_action(name).effect != "read":
            raise ActionError(
                "conflict",
                "Access here is read only, so nothing can be changed. "
                "The person can change that in the app's Settings.",
            )
        return agent.call(conn, name, arguments, actor=actor, origin="mcp")


def _client_label(ctx) -> str:
    params = ctx.session.client_params
    claimed = (
        params.client_info.name if params else "",
        ctx.request.headers.get("user-agent", ""),
    )
    for text in claimed:
        for prefix, label in _CLIENTS:
            if text.lower().startswith(prefix):
                return label
    return "Another app"


def _build():
    """A new server and its manager."""
    import mcp_types as types
    from mcp.server.lowlevel import Server
    from mcp.server.streamable_http_manager import StreamableHTTPSessionManager
    from mcp.shared.exceptions import MCPError

    def authorization(ctx) -> list[str]:
        return ctx.request.headers.getlist("authorization")

    async def list_tools(ctx, params):
        try:
            mode = await to_thread.run_sync(_mode, authorization(ctx))
        except ActionError as e:
            raise MCPError(code=types.INVALID_REQUEST, message=e.message) from None
        return types.ListToolsResult(tools=[
            types.Tool(
                name=tool.name,
                description=tool.summary,
                input_schema=tool.input_schema,
                annotations=types.ToolAnnotations(
                    read_only_hint=tool.read_only,
                    destructive_hint=tool.destructive,
                    idempotent_hint=tool.idempotent,
                    open_world_hint=False,
                ),
            )
            for tool in agent.tools("mcp", mode)
        ])

    def error(message: str):
        return types.CallToolResult(content=[types.TextContent(type="text", text=message)], is_error=True)

    async def call_tool(ctx, params):
        actor = f"mcp:{_client_label(ctx)}"
        try:
            data = await to_thread.run_sync(
                partial(_call, params.name, params.arguments, actor, authorization(ctx))
            )
            # A link into the app is relative; an assistant needs the whole address.
            link = data.get("link")
            if link and link.startswith("#"):
                data["link"] = f"http://127.0.0.1:{ctx.request.scope['server'][1]}/{link}"
            text = json.dumps(data, ensure_ascii=False)
        except ActionError as e:
            return error(e.message)
        except Exception:
            logger.exception("an assistant's call failed | tool=%r", params.name)
            return error("Something went wrong in Finance Copilot. Its log has the detail.")
        return types.CallToolResult(
            content=[types.TextContent(type="text", text=text)], structured_content=data,
        )

    server = Server(
        "finance-copilot",
        version=app_version(),
        instructions=INSTRUCTIONS,
        on_list_tools=list_tools,
        on_call_tool=call_tool,
        # No tool asks for an argument to be repeated in a header, so there is nothing to
        # check against a schema (which would read the tool list on every call).
        get_tool_input_schema=lambda name: None,
    )
    return StreamableHTTPSessionManager(server, json_response=True, stateless=True)
