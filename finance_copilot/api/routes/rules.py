"""User-authored categorization rules (Settings > Rules > Your rules)."""
from __future__ import annotations

import sqlite3

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException
from pydantic import BaseModel

from finance_copilot.actions.write_common import after_response, still_there
from finance_copilot.api.deps import get_db
from finance_copilot.changes.engine import apply_now
from finance_copilot.db.queries.categories import CategoryError
from finance_copilot.db.queries.user_rules import get_user_rule, list_user_rules, preview_rule

router = APIRouter()


class RuleBody(BaseModel):
    pattern: str
    category: str
    subcategory: str | None = None
    merchant: str | None = None


class RulePatch(BaseModel):
    pattern: str | None = None
    category: str | None = None
    subcategory: str | None = None
    merchant: str | None = None
    enabled: bool | None = None


@router.get("")
def list_all(conn: sqlite3.Connection = Depends(get_db)):
    return list_user_rules(conn)


@router.post("/preview")
def preview(body: RuleBody, conn: sqlite3.Connection = Depends(get_db)):
    """What this rule would match and change, before it's saved or applied."""
    try:
        return preview_rule(conn, body.pattern, body.category, body.subcategory)
    except CategoryError as e:
        raise HTTPException(status_code=422, detail=str(e)) from e


@router.post("", status_code=201)
def create(body: RuleBody, conn: sqlite3.Connection = Depends(get_db)):
    out, change_id = apply_now(conn, "create_rule", body.model_dump())
    return {**still_there(get_user_rule(conn, out.rule_id), "Rule"), "change_id": change_id}


@router.patch("/{rule_id}")
def patch(rule_id: str, body: RulePatch, conn: sqlite3.Connection = Depends(get_db)):
    _, change_id = apply_now(conn, "update_rule", {"rule_id": rule_id, **body.model_dump(exclude_unset=True)})
    return {**still_there(get_user_rule(conn, rule_id), "Rule"), "change_id": change_id}


@router.delete("/{rule_id}")
def remove(rule_id: str, conn: sqlite3.Connection = Depends(get_db)):
    _, change_id = apply_now(conn, "delete_rule", {"rule_id": rule_id})
    return {"change_id": change_id}


@router.post("/{rule_id}/apply")
def apply(rule_id: str, background_tasks: BackgroundTasks, conn: sqlite3.Connection = Depends(get_db)):
    """Label the transactions this rule matches today. Labels a human set
    (manual, imported) are never touched."""
    with after_response(background_tasks.add_task):
        out, change_id = apply_now(conn, "apply_rule", {"rule_id": rule_id})
    return {**out.model_dump(exclude={"transaction_ids"}), "change_id": change_id}
