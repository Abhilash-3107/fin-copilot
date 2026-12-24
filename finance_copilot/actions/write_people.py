"""The people the user knows."""
from __future__ import annotations

import sqlite3

from pydantic import BaseModel, Field

from finance_copilot.actions.errors import ActionError
from finance_copilot.actions.registry import ActionInput, action, in_summary
from finance_copilot.actions.write_common import PatchInput
from finance_copilot.db.queries.people import (
    create_person,
    delete_person,
    find_duplicate_person,
    get_person,
    update_person,
)


def _clean(
    conn: sqlite3.Connection, name: str, upi: str | None, exclude_id: str | None = None, check_token: bool = True
) -> tuple[str, str | None]:
    """Trim the name and match, and refuse a second copy of the same person."""
    name = name.strip()
    upi = (upi or "").strip() or None
    if not name:
        raise ActionError("invalid_input", "Give the person a name.")
    # A short match is a collision hazard: names are matched by word prefix, so 'ma' would
    # fire on MAHESH, MANOJ and MAX Fashion. A VPA (with '@') is matched exactly.
    if check_token and upi and "@" not in upi and len(upi) < 3:
        raise ActionError("invalid_input", "Match token must be at least 3 characters (it matches by name prefix).")
    clash = find_duplicate_person(conn, name, upi, exclude_id)
    if clash:
        have = f"You already have {clash['name']}"
        raise ActionError("conflict", f'{have} with the match "{clash["upi"]}".' if clash["upi"] else f"{have}.")
    return name, upi


def _person(conn: sqlite3.Connection, person_id: str) -> dict:
    person = get_person(conn, person_id)
    if not person:
        raise ActionError("not_found", "Person not found")
    return person


class _Person(BaseModel):
    person_id: str


@action(name="add_person", effect="write", summary="Add a person",
        tier="change", destructive=False, idempotent=True, always=True)
class AddPerson:
    class Input(ActionInput):
        name: str = Field(description="The person's name")
        upi: str | None = Field(None, description="Words or a UPI address their transactions are recognised by")
        relationship: str | None = Field(None, description="Who they are to the user, such as friend or family")

    Output = _Person

    @staticmethod
    def apply(conn, inp, change) -> _Person:
        name, upi = _clean(conn, inp.name, inp.upi)
        person = create_person(conn, name, upi, inp.relationship or None)
        change.summary = f"Added {in_summary(name)} to People"
        return _Person(person_id=person["id"])


@action(name="update_person", effect="write", summary="Change a person's name, match or relationship",
        tier="change", destructive=False, idempotent=True, always=True)
class UpdatePerson:
    unclearable = {"name": "A person needs a name."}

    class Input(PatchInput):
        person_id: str = Field(description="A person's id, from list_people")
        name: str | None = Field(None, description="The new name")
        upi: str | None = Field(
            None, description="Words or a UPI address their transactions are recognised by. Empty text clears it")
        relationship: str | None = Field(None, description="Who they are to the user. Empty text clears it")

    Output = _Person

    @staticmethod
    def apply(conn, inp, change) -> _Person:
        current = _person(conn, inp.person_id)
        sent = inp.model_fields_set
        name, upi = _clean(
            conn,
            current["name"] if inp.name is None else inp.name,
            inp.upi if "upi" in sent else current["upi"],
            exclude_id=inp.person_id,
            # A match saved before the 3-character rule stays editable on its own terms.
            check_token="upi" in sent,
        )
        relationship = (inp.relationship or None) if "relationship" in sent else current["relationship"]
        update_person(conn, inp.person_id, name, upi, relationship)
        was = current["name"]
        change.summary = f"Renamed {in_summary(was)} to {in_summary(name)}" if name != was else f"Changed {in_summary(was)} in People"
        return _Person(person_id=inp.person_id)


@action(name="delete_person", effect="write", summary="Delete a person; groups keep the name",
        tier="change", destructive=True, idempotent=True, always=True)
class DeletePerson:
    class Input(ActionInput):
        person_id: str = Field(description="A person's id, from list_people")

    Output = _Person

    @staticmethod
    def apply(conn, inp, change) -> _Person:
        name = _person(conn, inp.person_id)["name"]
        delete_person(conn, inp.person_id)
        change.summary = f"Removed {in_summary(name)} from People"
        return _Person(person_id=inp.person_id)
