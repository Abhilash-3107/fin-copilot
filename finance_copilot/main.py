"""FastAPI app entry point."""
from __future__ import annotations

import logging
import secrets
from contextlib import asynccontextmanager
from pathlib import Path

import httpx
from fastapi import FastAPI

from finance_copilot import app_version
from finance_copilot.config import settings

logging.basicConfig(
    level=settings.log_level.upper(),
    format="%(asctime)s  %(levelname)-8s  %(name)s  %(message)s",
    datefmt="%H:%M:%S",
)
# httpx logs every request at INFO. The app polls Ollama on each health check,
# so at the default level the launcher's terminal filled with request lines.
# Failures still surface through our own warnings and httpx's WARNING output.
for _noisy in ("httpx", "httpcore"):
    logging.getLogger(_noisy).setLevel(max(logging.WARNING, logging.root.level))
from fastapi.staticfiles import StaticFiles

from finance_copilot.api import errors, own_page
from finance_copilot.api.routes import (
    accounts,
    annotations,
    assistant,
    categories,
    changes,
    chat,
    config,
    data,
    embeddings,
    groups,
    insights,
    local_llm,
    months,
    people,
    permissions,
    policies,
    rules,
    statements,
    transactions,
    transfers,
    years,
)
from finance_copilot.assistant import server as assistant_server
from finance_copilot.db.connection import get_connection

# The built SPA rides inside the wheel as finance_copilot/ui_dist (force-included
# at build time); a dev checkout serves ui/dist instead. Wheels install as plain
# directories, so Path(__file__) resolution covers both cases.
_BUNDLED_DIST = Path(__file__).parent / "ui_dist"
_CHECKOUT_DIST = Path(__file__).parent.parent / "ui" / "dist"


@asynccontextmanager
async def lifespan(app: FastAPI):
    # Apply pending migrations once at startup; per-request connections skip this.
    from finance_copilot.clock import today
    from finance_copilot.db.lifecycle import reconcile_database
    from finance_copilot.db.restore_points import remove_left_uploads

    today()  # a malformed FC_TODAY should stop the app here, not on the first demo load
    # Before anything touches the ledger or its jobs: a second copy on this
    # folder must stop here, not reap and run the first copy's work.
    from pathlib import Path

    from finance_copilot.db.folder_lock import lock_data_folder, unlock_data_folder

    folder = Path(settings.db_path).parent
    took_lock = lock_data_folder(folder)
    try:
        conn = get_connection()
        try:
            reconcile_database(conn)
        finally:
            conn.close()
        remove_left_uploads()
        # Sorting jobs wait in the database; this one thread runs them in turn,
        # starting with any a previous run left queued.
        from finance_copilot.api.routes.annotations import runner
        from finance_copilot.chat import check as chat_check
        from finance_copilot.chat import turn as chat_turn

        runner.start()
        try:
            async with assistant_server.running(app):
                yield
        finally:
            # A check asks a provider on threads Python waits for at exit.
            chat_check.stop()
            chat_turn.stop()
            runner.stop()
    finally:
        if took_lock:
            unlock_data_folder(folder)


app = FastAPI(title="Finance Copilot", lifespan=lifespan)

errors.install(app)


# Opt-in token gate (4.9): when settings.api_token is set, every /api request
# except health must present it. Off by default so the loopback single-user case
# is unaffected; this exists for a deliberate LAN bind where the app would
# otherwise serve bank statements to the whole network with no auth.
# FastAPI's schema and docs pages sit outside /api/; they describe every route,
# so they're gated along with it.
_SCHEMA_PATHS = frozenset({"/docs", "/docs/oauth2-redirect", "/redoc", "/openapi.json"})


# Demo-instance guardrails (FC_DEMO_MODE=1): the hosted demo must be incapable
# of receiving real user data or leaking anything, at the API layer - hiding
# buttons in the UI is not a security boundary. (method, path-prefix) pairs.
_DEMO_BLOCKED = (
    ("POST", "/api/statements/upload"),   # real data must never land here
    ("DELETE", "/api/statements"),        # keep the shared dataset intact
    ("GET", "/api/data/backup"),          # nothing to exfiltrate, keep it that way
    ("POST", "/api/data/restore"),        # the shared dataset is not replaceable
    ("POST", "/api/data/delete-all"),
    ("DELETE", "/api/data/demo"),         # the shared sample data is the whole point
    ("PUT", "/api/config/llm"),           # no provider/API-key writes on a shared box
    ("POST", "/api/config/llm/test"),
    ("POST", "/api/local-llm"),           # no multi-GB downloads onto the demo box
    ("DELETE", "/api/local-llm"),
)


def _demo_blocks_assistants(method: str, path: str) -> bool:
    """The demo has no /mcp at all, and nothing about assistants can be written. Read
    from the path's segments, so no spelling of it (slashes, capitals) gets through."""
    parts = [part for part in path.lower().split("/") if part]
    if parts[:1] == ["mcp"]:
        return True
    return parts[:2] in (["api", "assistant"], ["api", "chat"]) and method not in ("GET", "HEAD")


@app.middleware("http")
async def demo_mode_guard(request, call_next):
    from fastapi.responses import JSONResponse

    if settings.demo_mode:
        path = request.scope["path"]  # url.path is put together with the Host header
        blocked = _demo_blocks_assistants(request.method, path) or any(
            request.method == method and path.startswith(prefix) for method, prefix in _DEMO_BLOCKED
        )
        if blocked:
            return JSONResponse(
                status_code=403,
                content={
                    "detail": "This is the shared demo - it never accepts real data. "
                    "Run Finance Copilot locally (uvx finance-copilot) to use your own statements."
                },
            )
    return await call_next(request)


@app.middleware("http")
async def require_api_token(request, call_next):
    from fastapi.responses import JSONResponse

    token = settings.api_token
    path = request.scope["path"]  # url.path is put together with the Host header
    gated = (path.startswith("/api/") and path != "/api/health") or path in _SCHEMA_PATHS
    if token and gated:
        presented = (own_page.token_given(request) or "").encode()
        # Constant-time so a LAN client can't recover the secret byte by byte.
        if not secrets.compare_digest(presented, token.encode()):
            return JSONResponse(status_code=401, content={"detail": "Missing or invalid API token"})
    return await call_next(request)


# Registered last, so it is asked first: what another web page sends is refused before
# anything else looks at it. The demo is served under a domain and holds sample data only.
@app.middleware("http")
async def refuse_other_pages(request, call_next):
    from fastapi.responses import JSONResponse

    if not settings.demo_mode and request.scope["path"].startswith("/api/"):
        why = own_page.refusal(request)
        if why:
            return JSONResponse(status_code=403, content={"detail": why})
    return await call_next(request)


# All API routes live under /api so they can never collide with SPA client routes.
app.include_router(accounts.router, prefix="/api/accounts", tags=["accounts"])
app.include_router(statements.router, prefix="/api/statements", tags=["statements"])
app.include_router(transactions.router, prefix="/api/transactions", tags=["transactions"])
app.include_router(annotations.router, prefix="/api/annotations", tags=["annotations"])
app.include_router(assistant.router, prefix="/api/assistant", tags=["assistant"])
app.include_router(transfers.router, prefix="/api/transfers", tags=["transfers"])
app.include_router(groups.router, prefix="/api/groups", tags=["groups"])
app.include_router(people.router, prefix="/api/people", tags=["people"])
app.include_router(rules.router, prefix="/api/rules", tags=["rules"])
app.include_router(policies.router, prefix="/api/policies", tags=["policies"])
app.include_router(embeddings.router, prefix="/api/embeddings", tags=["embeddings"])
app.include_router(categories.router, prefix="/api/categories", tags=["categories"])
app.include_router(changes.router, prefix="/api/changes", tags=["changes"])
app.include_router(chat.router, prefix="/api/chat", tags=["chat"])
app.include_router(config.router, prefix="/api/config", tags=["config"])
app.include_router(permissions.router, prefix="/api/assistant/permissions", tags=["assistant"])
app.include_router(insights.router, prefix="/api/insights", tags=["insights"])
app.include_router(months.router, prefix="/api/months", tags=["months"])
app.include_router(years.router, prefix="/api/years", tags=["years"])
app.include_router(data.router, prefix="/api/data", tags=["data"])
app.include_router(local_llm.router, prefix="/api/local-llm", tags=["local-llm"])


@app.get("/api/health")
def health():
    """Check Ollama availability and which models are loaded vs pulled."""
    ollama_ok = False
    loaded: list[str] = []
    pulled: list[str] = []

    try:
        ps = httpx.get(f"{settings.ollama_url}/api/ps", timeout=3.0)
        ps.raise_for_status()
        loaded = [m["name"] for m in ps.json().get("models", [])]
        ollama_ok = True
    except Exception:
        pass

    if ollama_ok:
        try:
            tags = httpx.get(f"{settings.ollama_url}/api/tags", timeout=3.0)
            tags.raise_for_status()
            pulled = [m["name"] for m in tags.json().get("models", [])]
        except Exception:
            pass

    def _model_status(name: str) -> dict:
        # Ollama names may include tags like "qwen3.5:7b" - match prefix too
        is_loaded = any(m == name or m.startswith(name + ":") for m in loaded)
        is_pulled = any(m == name or m.startswith(name + ":") for m in pulled)
        if is_loaded:
            status = "running"
        elif is_pulled:
            status = "available"
        else:
            status = "not_pulled"
        return {"name": name, "status": status}

    # One plain sentence for the UI when a capability is off - the no-AI state
    # is a tier, not a failure.
    provider = settings.llm_provider
    if provider == "none":
        ai_message = (
            "Only your rules and remembered payees are categorising. "
            "Add an AI model for the rest."
        )
    elif provider == "ollama" and not ollama_ok:
        ai_message = (
            "Ollama isn't reachable right now, so only your rules "
            "and remembered payees are categorising."
        )
    else:
        ai_message = ""
    from finance_copilot.pipeline.embed import local_embeddings_installed

    # False only on a Python where fastembed could not be installed.
    local_embeddings_available = local_embeddings_installed()
    if settings.embedding_provider == "local":
        # In-process; weights download on first embed.
        embeddings_status = "ok" if local_embeddings_available else "unavailable"
    elif settings.embedding_provider == "none":
        embeddings_status = "off"
    else:
        embeddings_status = "ok" if ollama_ok else "unavailable"

    return {
        "version": app_version(),
        "llm_provider": provider,
        "ai_message": ai_message,
        "embedding_provider": settings.embedding_provider,
        "embeddings": embeddings_status,
        # Settings disables the Built-in embeddings option when this is false.
        "local_embeddings_available": local_embeddings_available,
        "ollama": "ok" if ollama_ok else "unavailable",
        "chat_model": _model_status(settings.ollama_model),
        "embedding_model": _model_status(settings.ollama_embedding_model),
        # Lets the SPA know it must present a token (prompt for it) without
        # leaking the token itself.
        "auth_required": bool(settings.api_token),
        # The SPA shows the persistent "sample data" banner off this flag.
        "demo_mode": settings.demo_mode,
    }


# Before the page route, which would otherwise answer /mcp.
assistant_server.mount(app)

# Paths that are never a page: an assistant's client asks for these and must hear "not
# found", not be handed the app.
_NOT_PAGES = ("mcp", ".well-known")


def add_page_routes(target: FastAPI, dist_dir: Path) -> None:
    """Serve the built interface in `dist_dir`."""
    from fastapi.exceptions import HTTPException
    from fastapi.responses import FileResponse

    target.mount("/assets", StaticFiles(directory=str(dist_dir / "assets")), name="assets")

    # Catch-all SPA fallback (registered last): client routes like /review or
    # /insights resolve to index.html on refresh/deep link; unknown /api paths
    # still 404 as JSON.
    @target.get("/{full_path:path}", include_in_schema=False)
    def serve_spa(full_path: str):
        if full_path.startswith("api/") or full_path.lstrip("/").split("/")[0].lower() in _NOT_PAGES:
            raise HTTPException(status_code=404, detail="Not found")
        candidate = (dist_dir / full_path).resolve()
        if full_path and candidate.is_relative_to(dist_dir.resolve()) and candidate.is_file():
            return FileResponse(str(candidate))
        return FileResponse(str(dist_dir / "index.html"))


DIST_DIR = _BUNDLED_DIST if _BUNDLED_DIST.exists() else _CHECKOUT_DIST

if DIST_DIR.exists():
    add_page_routes(app, DIST_DIR)

else:
    @app.get("/", include_in_schema=False)
    def root():
        return {
            "message": "UI not built. Run `npm run dev` in ui/ for development, "
                       "or `npm run build` to serve the production bundle from here.",
            "api_docs": "/docs",
        }
