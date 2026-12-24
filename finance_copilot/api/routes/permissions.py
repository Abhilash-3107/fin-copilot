"""What an assistant is allowed to do without asking: list and take back."""
from __future__ import annotations

import sqlite3

from fastapi import APIRouter, Depends, HTTPException

from finance_copilot.api.deps import get_db
from finance_copilot.api.own_page import require_own_page
from finance_copilot.changes import permissions

router = APIRouter()


@router.get("")
def list_permissions(conn: sqlite3.Connection = Depends(get_db)):
    return permissions.listed(conn)


@router.delete("", dependencies=[Depends(require_own_page)])
def revoke_all(conn: sqlite3.Connection = Depends(get_db)):
    return {"revoked": permissions.revoke_all(conn)}


@router.delete("/{permission_id}", dependencies=[Depends(require_own_page)])
def revoke(permission_id: str, conn: sqlite3.Connection = Depends(get_db)):
    if not permissions.revoke(conn, permission_id):
        raise HTTPException(status_code=404, detail="That permission isn't there any more.")
    return {"revoked": 1}
