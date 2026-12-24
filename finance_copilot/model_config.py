"""The model the app asks: what may be chosen, where it sends text, and where the saved
key may go. Settings > Categorising (api/routes/config.py) and the assistant's set_model
share these rules.

The saved key belongs to the address it was saved for: its scheme, host and port
(`origin`). An address is read with the same parser that sends the request, so what is
compared is what is connected to.
"""
from __future__ import annotations

import ipaddress
import re
import sqlite3
from urllib.parse import quote, urlsplit

import httpx

from finance_copilot.config import settings
from finance_copilot.db.queries.app_settings import get_llm_config

PROVIDERS = ("ollama", "openai", "local", "none")
EMBEDDING_PROVIDERS = ("ollama", "local", "none")

NOT_AN_ADDRESS = (
    "Give a web address such as https://host/v1 or http://127.0.0.1:11434, with no user name, "
    "password, question mark or spaces; its path holds only letters, digits and . _ ~ - /."
)


def parse_address(text: str) -> httpx.URL | None:
    """`text` as an address the app may be pointed at, None when it is not a plain one.
    No user name, query or fragment (each can carry a secret or hide the real host), ASCII
    only (a look-alike letter would read as another host) and no long run of digits in the
    host (summaries mask those, so the person could not tell two hosts apart)."""
    if not text.isascii() or re.search(r"[\s\x00-\x1f\x7f\\@?#]", text):
        return None
    try:
        url = httpx.URL(text)
        port = url.port
    except (httpx.InvalidURL, ValueError):
        return None
    host = url.host
    if url.scheme not in ("http", "https") or not host or url.userinfo or re.search(r"\d{9}", host):
        return None
    if port is not None and not 0 < port < 65536:
        return None
    return url


def plain_for_an_assistant(text: str) -> bool:
    """A narrower rule for an address an assistant writes, which the person reads inside a
    sentence: nothing encoded, and no character that could end it and start another."""
    if parse_address(text) is None or "%" in text:
        return False
    parts = urlsplit(text)
    return bool(
        re.fullmatch(r"[A-Za-z0-9._:\[\]-]+", parts.netloc) and re.fullmatch(r"[A-Za-z0-9._~/-]*", parts.path))


def origin(text: str) -> tuple:
    """(scheme, host, port) of an address. Two that differ in any are two places to send a
    key to. Text that is no address is only ever the same as itself."""
    try:
        url = httpx.URL(text)
        return url.scheme, url.raw_host, url.port
    except (httpx.InvalidURL, ValueError):
        return ("", text, None)


def shown_address(text: str, secret: str = "") -> str:
    """An address as it may be read back: without what can carry a password or a key, and
    with its path as it is sent, never decoded."""
    if not text:
        return ""
    try:
        url = httpx.URL(text)
        host = url.raw_host.decode("ascii")
        port = url.port
        path = url.raw_path.split(b"?")[0].decode("ascii")
    except (httpx.InvalidURL, ValueError, UnicodeDecodeError):
        return "(not a web address)"
    if not url.scheme or not host:
        return "(not a web address)"
    where = f"[{host}]" if ":" in host else host
    shown = f"{url.scheme}://{where}{f':{port}' if port else ''}{path.rstrip('/')}"
    if secret:
        shown = shown.replace(secret, "...").replace(quote(secret, safe=""), "...")
    return shown


def is_this_computer(text: str) -> bool:
    try:
        host = httpx.URL(text).host
    except (httpx.InvalidURL, ValueError):
        return False
    if host == "localhost":
        return True
    try:
        found = ipaddress.ip_address(host)
    except ValueError:
        return False
    return found.is_loopback or found.is_unspecified


def _elsewhere(text: str) -> str:
    """The host a request to `text` goes to, "" when it stays on this computer."""
    if is_this_computer(text):
        return ""
    try:
        return httpx.URL(text).raw_host.decode("ascii") or "an unknown host"
    except (httpx.InvalidURL, ValueError, UnicodeDecodeError):
        return "an unknown host"


def where_text_goes(cfg: dict) -> str:
    """Where categorising sends the text of transactions under this configuration."""
    provider = cfg["llm_provider"]
    hosts = []
    if provider == "openai" and (host := _elsewhere(cfg["llm_base_url"])):
        hosts.append(host)
    if "ollama" in (provider, cfg["embedding_provider"]) and (host := _elsewhere(cfg["ollama_url"])):
        hosts.append(host)
    if hosts:
        return f"The text of transactions is sent to {' and '.join(dict.fromkeys(hosts))}, outside this computer."
    if provider == "none":
        return "No AI model is set up, so only rules and remembered payees are used."
    return "The model runs on this computer, so nothing leaves it."


def current_where_text_goes(conn: sqlite3.Connection) -> str:
    return where_text_goes(get_llm_config(conn))


def choice_problem(values: dict) -> str | None:
    """Why this model choice cannot be saved, None when it can."""
    provider = values.get("llm_provider")
    if provider is not None and provider not in PROVIDERS:
        return f"Pick one of: {', '.join(sorted(PROVIDERS))}."
    embed_provider = values.get("embedding_provider")
    if embed_provider is not None and embed_provider not in EMBEDDING_PROVIDERS:
        return f"Pick one of: {', '.join(sorted(EMBEDDING_PROVIDERS))}."
    # Only a switch to "local" is refused. A user who chose it on another Python
    # still has it stored, and the form re-sends every field, so refusing the
    # unchanged value would block saving any other setting.
    if embed_provider == "local" and settings.embedding_provider != "local":
        from finance_copilot.pipeline.embed import local_embeddings_installed

        if not local_embeddings_installed():
            return (
                "The built-in matcher isn't available on this Python version. "
                "Use Ollama, or run Finance Copilot with Python 3.14: "
                "uvx --python 3.14 finance-copilot"
            )
    return None

