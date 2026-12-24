"""Review policies (Settings > Rules > Policies): a standing answer to a whole
class of review questions. Every change re-decides what it can affect: the
waiting queue and the labels policies made."""
from __future__ import annotations

import sqlite3
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from finance_copilot.actions.write_common import still_there
from finance_copilot.api.deps import get_db
from finance_copilot.changes.engine import apply_now
from finance_copilot.db.queries.app_settings import get_confidence_threshold
from finance_copilot.db.queries.categories import CategoryError, require_category_ids
from finance_copilot.db.queries.months import OUTSIDE_CLOSED_MONTHS_SQL
from finance_copilot.db.queries.review_policies import (
    SMALL_PERSONAL_PAYMENT,
    get_policy,
    list_policies,
    match_policy,
)

router = APIRouter()


class PolicyBody(BaseModel):
    kind: Literal["small_personal_payment"] = SMALL_PERSONAL_PAYMENT
    max_amount: float = Field(gt=0, allow_inf_nan=False)
    category: str
    subcategory: str | None = None


class PolicyPatch(BaseModel):
    max_amount: float | None = Field(default=None, gt=0, allow_inf_nan=False)
    category: str | None = None
    subcategory: str | None = None
    enabled: bool | None = None


def _answer(conn: sqlite3.Connection, policy_id: str, out, change_id: str | None) -> dict:
    return {
        **still_there(get_policy(conn, policy_id), "Policy"),
        "resolved": out.resolved, "reevaluation_failed": out.reevaluation_failed, "change_id": change_id,
    }


@router.get("")
def list_all(conn: sqlite3.Connection = Depends(get_db)):
    return list_policies(conn)


@router.post("/preview")
def preview(body: PolicyBody, conn: sqlite3.Connection = Depends(get_db)):
    """How many transactions waiting for review this policy would sort now."""
    try:
        require_category_ids(conn, body.category, body.subcategory)
    except CategoryError as e:
        raise HTTPException(status_code=422, detail=str(e)) from e
    draft = [{**body.model_dump(), "enabled": True}]
    queued = conn.execute(
        "SELECT t.* FROM transactions t LEFT JOIN annotations a ON a.transaction_id = t.id "
        "WHERE (a.id IS NULL OR (a.source NOT IN ('manual', 'imported') AND a.confidence < ?)) "
        f"AND {OUTSIDE_CLOSED_MONTHS_SQL}",
        (get_confidence_threshold(conn),),
    ).fetchall()
    return {"matches": sum(match_policy(conn, draft, dict(r), as_of=None) is not None for r in queued)}


@router.post("", status_code=201)
def create(body: PolicyBody, conn: sqlite3.Connection = Depends(get_db)):
    out, change_id = apply_now(conn, "create_policy", body.model_dump())
    return _answer(conn, out.policy_id, out, change_id)


@router.patch("/{policy_id}")
def patch(policy_id: str, body: PolicyPatch, conn: sqlite3.Connection = Depends(get_db)):
    out, change_id = apply_now(
        conn, "update_policy", {"policy_id": policy_id, **body.model_dump(exclude_unset=True)})
    return _answer(conn, policy_id, out, change_id)


@router.delete("/{policy_id}")
def remove(policy_id: str, conn: sqlite3.Connection = Depends(get_db)):
    """Delete a policy; the labels it made are re-decided (back to review when
    nothing else settles them)."""
    out, change_id = apply_now(conn, "delete_policy", {"policy_id": policy_id})
    return {
        "returned_to_review": out.returned_to_review,
        "reevaluation_failed": out.reevaluation_failed,
        "change_id": change_id,
    }
