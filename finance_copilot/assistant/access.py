"""Whether assistants may reach the ledger, and the token that lets one in.

Both live in the ledger's app_settings and are read on every request, so a change takes
effect at once. Off is the default, and the state of a ledger that says nothing. Only the
token's hash is stored: the token is returned once, by whatever made it. Neither value is
carried by a backup or a restore point (db/restore_points.ACCESS_KEYS).
"""
from __future__ import annotations

import hashlib
import secrets
import sqlite3

from finance_copilot.actions.errors import ActionError
from finance_copilot.db.connection import write_transaction
from finance_copilot.db.queries.app_settings import _get, _set
from finance_copilot.db.restore_points import ACCESS_KEYS

MODES = ("off", "read", "change")
_MODE_KEY, _HASH_KEY = ACCESS_KEYS


def get_mode(conn: sqlite3.Connection) -> str:
    stored = _get(conn, _MODE_KEY)
    return stored if stored in MODES else "off"


def has_token(conn: sqlite3.Connection) -> bool:
    return _get(conn, _HASH_KEY) is not None


def digest(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def token_matches(conn: sqlite3.Connection, presented: str) -> bool:
    stored = _get(conn, _HASH_KEY)
    # Constant time, over hashes, so nothing about the token shows in how long a refusal takes.
    return stored is not None and secrets.compare_digest(digest(presented).encode(), stored.encode())


def _make_token(conn: sqlite3.Connection) -> str:
    token = secrets.token_urlsafe(32)  # 256 random bits
    _set(conn, _HASH_KEY, digest(token))
    return token


def set_mode(conn: sqlite3.Connection, mode: str) -> str | None:
    """Set the mode. Returns the new token when this turns access on, else None. Off
    throws the token away."""
    if mode not in MODES:
        raise ValueError(f"unknown mode {mode!r}")
    with write_transaction(conn):
        was = get_mode(conn)
        _set(conn, _MODE_KEY, mode)
        if mode == "off":
            conn.execute("DELETE FROM app_settings WHERE key = ?", (_HASH_KEY,))
            return None
        return _make_token(conn) if was == "off" else None


def new_token(conn: sqlite3.Connection) -> str:
    """Replace the token; the old one stops working at once."""
    with write_transaction(conn):
        if get_mode(conn) == "off":
            raise ActionError("conflict", "Access for assistants is off. Turn it on first.")
        return _make_token(conn)
