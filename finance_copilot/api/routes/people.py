"""People/contacts routes: create, list, delete."""
from __future__ import annotations

import sqlite3

from fastapi import APIRouter, Depends
from pydantic import BaseModel

from finance_copilot.actions.write_common import still_there
from finance_copilot.api.deps import get_db
from finance_copilot.changes.engine import apply_now
from finance_copilot.db.queries.groups import people_with_standing
from finance_copilot.db.queries.people import get_person

router = APIRouter()


class PersonCreate(BaseModel):
    name: str
    upi: str | None = None
    relationship: str | None = None


def _answer(conn: sqlite3.Connection, person_id: str, change_id: str | None) -> dict:
    person = still_there(get_person(conn, person_id), "Person")
    return {**{key: person[key] for key in ("id", "name", "upi", "relationship")}, "change_id": change_id}


@router.post("", status_code=201)
def create(body: PersonCreate, conn: sqlite3.Connection = Depends(get_db)):
    out, change_id = apply_now(conn, "add_person", body.model_dump())
    return _answer(conn, out.person_id, change_id)


@router.get("")
def list_all(q: str = "", conn: sqlite3.Connection = Depends(get_db)):
    """List people (optionally name/upi-filtered), each with their one balance
    (what they owe you, negative when you owe them) and its per-group parts, plus
    match count and sent/received over the transactions their match-token matches."""
    return people_with_standing(conn, q)


class PersonUpdate(BaseModel):
    """Every field is optional; one that is left out stays as it is. An explicit
    null clears the match or the relationship."""
    name: str | None = None
    upi: str | None = None
    relationship: str | None = None


@router.patch("/{person_id}")
def update(person_id: str, body: PersonUpdate, conn: sqlite3.Connection = Depends(get_db)):
    _, change_id = apply_now(conn, "update_person", {"person_id": person_id, **body.model_dump(exclude_unset=True)})
    return {**still_there(get_person(conn, person_id), "Person"), "change_id": change_id}


@router.delete("/{person_id}")
def remove(person_id: str, conn: sqlite3.Connection = Depends(get_db)):
    _, change_id = apply_now(conn, "delete_person", {"person_id": person_id})
    return {"change_id": change_id}
