"""Insights route: server-side aggregation for the Money Map page."""
from __future__ import annotations

import sqlite3

from fastapi import APIRouter, Depends, HTTPException, Query

from finance_copilot.api.deps import get_db
from finance_copilot.db.queries.habits import habits
from finance_copilot.db.queries.insights import summarize_insights

router = APIRouter()


@router.get("")
def get_insights(
    month: str | None = Query(None, pattern=r"^\d{4}-\d{2}$", description="YYYY-MM; defaults to the latest month with data"),
    account_id: str | None = Query(None, description="limit every figure to one account; default all accounts"),
    conn: sqlite3.Connection = Depends(get_db),
):
    return summarize_insights(conn, month, account_id=_known_account(conn, account_id))


@router.get("/habits")
def get_habits(
    months: int = Query(6, description="calendar months in the window: 6 or 12"),
    account_id: str | None = Query(None, description="limit every figure to one account; default all accounts"),
    conn: sqlite3.Connection = Depends(get_db),
):
    """What Money Map shows over time."""
    if months not in (6, 12):
        raise HTTPException(status_code=422, detail="months must be 6 or 12")
    return habits(conn, months=months, account_id=_known_account(conn, account_id))


def _known_account(conn: sqlite3.Connection, account_id: str | None) -> str | None:
    if account_id and not conn.execute("SELECT 1 FROM accounts WHERE id = ?", (account_id,)).fetchone():
        raise HTTPException(status_code=404, detail="Account not found")
    return account_id or None
