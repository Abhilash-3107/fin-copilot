"""Month routes: where each month stands, and closing and reopening one.

A month is open, ready (every step of its checklist done) or closed. Closing stores a
snapshot of the month's figures and the checklist as it stood; reopening deletes it.
Both are logged. What a closed month protects is enforced in the database (migration 046),
so a refused write answers 409 `month_closed` wherever it comes from (api/errors.py).
"""
from __future__ import annotations

import sqlite3

from fastapi import APIRouter, Depends, Path

from finance_copilot import clock
from finance_copilot.api.deps import get_db
from finance_copilot.changes.engine import apply_now
from finance_copilot.db.queries.changes import month_changes
from finance_copilot.db.queries.months import (
    MONTH_PATTERN,
    month_state,
    month_states,
)

router = APIRouter()

_MONTH = Path(..., pattern=MONTH_PATTERN, description="YYYY-MM")


@router.get("")
def get_months(conn: sqlite3.Connection = Depends(get_db)):
    """Every month with payments, every closed month and the current one, oldest first."""
    return {"current": clock.today().isoformat()[:7], "months": month_states(conn)}


@router.get("/{month}")
def get_month(month: str = _MONTH, conn: sqlite3.Connection = Depends(get_db)):
    return month_state(conn, month)


@router.get("/{month}/changes")
def get_changes(month: str = _MONTH, conn: sqlite3.Connection = Depends(get_db)):
    """What changed since the last close, payments that look paid twice and bank fees. For a
    closed month, as kept at the close (`available` false when it closed without them)."""
    return month_changes(conn, month)


@router.post("/{month}/close")
def post_close(month: str = _MONTH, conn: sqlite3.Connection = Depends(get_db)):
    """Close a ready month. 409 `not_ready` (with `open_steps`) or `already_closed`."""
    _, change_id = apply_now(conn, "close_month", {"month": month})
    return {**month_state(conn, month), "change_id": change_id}


@router.post("/{month}/reopen")
def post_reopen(month: str = _MONTH, conn: sqlite3.Connection = Depends(get_db)):
    """Reopen a closed month, deleting its snapshot. 409 `not_closed`."""
    _, change_id = apply_now(conn, "reopen_month", {"month": month})
    return {**month_state(conn, month), "change_id": change_id}
