"""The list of changes, what waits for approval, one change in words, undo and deciding."""
from __future__ import annotations

import sqlite3
from dataclasses import asdict
from typing import Literal

from fastapi import APIRouter, BackgroundTasks, Depends, Query
from pydantic import BaseModel

from finance_copilot import changes
from finance_copilot.actions.write_common import after_response
from finance_copilot.api.deps import get_db
from finance_copilot.api.own_page import require_own_page

router = APIRouter()

# What an action's own undo, or the work after it, adds to the answer.
_EXTRA = ("already_there", "groups_missing", "reevaluated", "reevaluation_failed")


@router.get("")
def list_changes(
    before: str | None = Query(None, description="id of the last change of the previous page"),
    limit: int = Query(50, ge=1, le=200),
    conn: sqlite3.Connection = Depends(get_db),
):
    return changes.list_changes(conn, before=before, limit=limit)


@router.get("/waiting")
def waiting_changes(
    origin: Literal["mcp", "chat"] | None = None,
    conversation_id: str | None = None,
    conn: sqlite3.Connection = Depends(get_db),
):
    """The changes waiting for approval, oldest first."""
    return changes.waiting(conn, origin=origin, conversation_id=conversation_id)


@router.get("/{change_id}")
def get_change(change_id: str, conn: sqlite3.Connection = Depends(get_db)):
    return changes.get_change(conn, change_id)


@router.post("/{change_id}/undo")
def undo_change(change_id: str, background_tasks: BackgroundTasks, conn: sqlite3.Connection = Depends(get_db)):
    """Put back what is still as the change left it, and name what was left. A deleted
    statement also says what the put-back left out (`already_there`, `groups_missing`), and
    a label what was decided again (`reevaluated`, `reevaluation_failed`)."""
    with after_response(background_tasks.add_task):
        done = asdict(changes.undo(conn, change_id))
    return {
        **{key: done["extra"][key] for key in _EXTRA if key in done["extra"]},
        **{key: done[key] for key in ("restored", "handed_on", "transactions", "left")},
    }


class Decision(BaseModel):
    approve: bool
    without: list[str] = []  # transactions to leave as they are
    remember: Literal["conversation", "always"] | None = None


@router.post("/{change_id}/decide", dependencies=[Depends(require_own_page)])
def decide_change(
    change_id: str, body: Decision, background_tasks: BackgroundTasks, conn: sqlite3.Connection = Depends(get_db)
):
    with after_response(background_tasks.add_task):
        decided = changes.decide(conn, change_id, body.approve, without=body.without, remember=body.remember)
    return {"id": decided.change_id, "status": decided.status}
