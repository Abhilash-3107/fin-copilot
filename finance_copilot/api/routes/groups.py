"""Transaction group routes: create groups, manage members, search."""
from __future__ import annotations

import sqlite3

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

from finance_copilot.actions.write_common import still_there
from finance_copilot.actions.write_groups import GroupType, Role
from finance_copilot.api.deps import get_db
from finance_copilot.changes.engine import apply_now
from finance_copilot.db.queries.groups import (
    empty_summary,
    get_group,
    list_groups_for_transaction,
    list_groups_with_summary,
    list_members_for_group,
    summarize_groups,
)
from finance_copilot.db.queries.months import closed_months
from finance_copilot.db.queries.payee import with_payee

router = APIRouter()

class GroupCreate(BaseModel):
    name: str
    note: str | None = None
    labels: list[str] = []


class MemberAdd(BaseModel):
    transaction_id: str
    role: Role | None = None
    people: list[str] = []
    txn_type: GroupType | None = None


class MemberPatch(BaseModel):
    people: list[str] | None = None
    labels: list[str] | None = None
    txn_type: GroupType | None = None
    role: Role | None = None


@router.post("", status_code=201)
def create(body: GroupCreate, conn: sqlite3.Connection = Depends(get_db)):
    out, change_id = apply_now(conn, "create_group", body.model_dump())
    group = still_there(get_group(conn, out.group_id), "Group")
    return {**{key: group[key] for key in ("id", "name", "note", "labels")}, "change_id": change_id}


@router.get("")
def list_all(q: str = "", conn: sqlite3.Connection = Depends(get_db)):
    """List groups (optionally name-filtered), each with the header rollup:
    date range, gross legs, your share, who owes, member count."""
    return list_groups_with_summary(conn, q)


@router.get("/{group_id}")
def get(group_id: str, conn: sqlite3.Connection = Depends(get_db)):
    group = get_group(conn, group_id)
    if not group:
        raise HTTPException(status_code=404, detail="Group not found")
    group["members"] = with_payee(conn, list_members_for_group(conn, group_id))
    closed = closed_months(conn)
    for m in group["members"]:
        # Its type and place in the group are frozen with the month; its tags are not.
        m["locked"] = m["txn_date"][:7] in closed
    # Same rollup the list serves, so the open card's header refreshes from the
    # server after every membership change instead of keeping the list's copy.
    group["summary"] = summarize_groups(conn, [group_id]).get(group_id, empty_summary())
    return group


class GroupPatch(BaseModel):
    """Every field is optional; one that is left out stays as it is."""
    name: str | None = None
    note: str | None = None
    labels: list[str] | None = None


@router.patch("/{group_id}")
def patch(group_id: str, body: GroupPatch, conn: sqlite3.Connection = Depends(get_db)):
    _, change_id = apply_now(conn, "update_group", {"group_id": group_id, **body.model_dump(exclude_unset=True)})
    return {**still_there(get_group(conn, group_id), "Group"), "change_id": change_id}


@router.delete("/{group_id}")
def remove(group_id: str, conn: sqlite3.Connection = Depends(get_db)):
    _, change_id = apply_now(conn, "delete_group", {"group_id": group_id})
    return {"change_id": change_id}


@router.post("/{group_id}/members", status_code=201)
def add(group_id: str, body: MemberAdd, conn: sqlite3.Connection = Depends(get_db)):
    _, change_id = apply_now(conn, "add_to_group", {"group_id": group_id, **body.model_dump()})
    return {"group_id": group_id, **body.model_dump(), "change_id": change_id}


@router.patch("/{group_id}/members/{transaction_id}")
def patch_member(
    group_id: str, transaction_id: str, body: MemberPatch, conn: sqlite3.Connection = Depends(get_db)
):
    member = {"group_id": group_id, "transaction_id": transaction_id, **body.model_dump()}
    _, change_id = apply_now(conn, "update_group_member", member)
    return {**member, "change_id": change_id}


@router.delete("/{group_id}/members/{transaction_id}")
def remove_member_route(
    group_id: str, transaction_id: str, conn: sqlite3.Connection = Depends(get_db)
):
    _, change_id = apply_now(conn, "remove_from_group", {"group_id": group_id, "transaction_id": transaction_id})
    return {"change_id": change_id}


@router.get("/for-transaction/{transaction_id}")
def groups_for_transaction(transaction_id: str, conn: sqlite3.Connection = Depends(get_db)):
    return list_groups_for_transaction(conn, transaction_id)
