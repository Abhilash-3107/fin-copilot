"""Groups of transactions and the transactions in them."""
from __future__ import annotations

import sqlite3
from typing import Literal

from pydantic import BaseModel, Field

from finance_copilot.actions.errors import ActionError
from finance_copilot.actions.registry import ActionInput, action, in_summary
from finance_copilot.actions.write_common import PatchInput, payee_of
from finance_copilot.db.queries.common import dump_string_list
from finance_copilot.db.queries.groups import (
    add_member,
    create_group,
    delete_group,
    find_group_by_name,
    get_group,
    group_of_transaction,
    remove_member,
    update_member,
)
from finance_copilot.db.queries.months import refuse_closed_payments

GroupType = Literal["split", "reimbursement", "refund", "transfer", "event"]
Role = Literal["paid", "received", "partial"]


def _clean_name(conn: sqlite3.Connection, name: str, exclude_id: str | None = None) -> str:
    """Trim the name, and refuse a blank one or one another group already has."""
    name = name.strip()
    if not name:
        raise ActionError("invalid_input", "Give the group a name.")
    clash = find_group_by_name(conn, name, exclude_id)
    if clash:
        raise ActionError("conflict", f'You already have a group called "{clash["name"]}".')
    return name


def _group(conn: sqlite3.Connection, group_id: str) -> dict:
    group = get_group(conn, group_id)
    if not group:
        raise ActionError("not_found", "Group not found")
    return group


class _Group(BaseModel):
    group_id: str


class _Member(BaseModel):
    group_id: str
    transaction_id: str


@action(name="create_group", effect="write", summary="Make a group of transactions",
        tier="change", destructive=False, idempotent=True, always=True)
class CreateGroup:
    class Input(ActionInput):
        name: str = Field(description="The group's name")
        note: str | None = Field(None, description="A note on the group")
        labels: list[str] = Field([], description="Words to label the group with")

    Output = _Group

    @staticmethod
    def apply(conn, inp, change) -> _Group:
        name = _clean_name(conn, inp.name)
        group = create_group(conn, name, (inp.note or "").strip() or None, inp.labels or None)
        change.summary = f"Made the group {in_summary(name)}"
        return _Group(group_id=group["id"])


@action(name="update_group", effect="write", summary="Rename a group or change its note or labels",
        tier="change", destructive=False, idempotent=True, always=True)
class UpdateGroup:
    unclearable = {"name": "A group needs a name."}

    class Input(PatchInput):
        group_id: str = Field(description="A group's id, from list_groups")
        name: str | None = Field(None, description="The new name")
        note: str | None = Field(None, description="The new note. Empty text clears it")
        labels: list[str] | None = Field(None, description="The new labels. An empty list clears them")

    Output = _Group

    @staticmethod
    def apply(conn, inp, change) -> _Group:
        was = _group(conn, inp.group_id)["name"]
        sets: dict = {}
        if inp.name is not None:
            sets["name"] = _clean_name(conn, inp.name, exclude_id=inp.group_id)
        if "note" in inp.model_fields_set:
            sets["note"] = (inp.note or "").strip() or None
        if inp.labels is not None:
            sets["labels"] = dump_string_list(inp.labels) if inp.labels else None
        if sets:
            assignments = ", ".join(f"{column} = ?" for column in sets)
            conn.execute(
                f"UPDATE transaction_groups SET {assignments} WHERE id = ?", [*sets.values(), inp.group_id])
        now = sets.get("name", was)
        change.summary = f"Renamed the group {in_summary(was)} to {in_summary(now)}" if now != was \
            else f"Changed the group {in_summary(was)}"
        return _Group(group_id=inp.group_id)


@action(name="delete_group", effect="write", summary="Delete a group; its transactions stay",
        tier="change", destructive=True, idempotent=True, always=True)
class DeleteGroup:
    class Input(ActionInput):
        group_id: str = Field(description="A group's id, from list_groups")

    Output = _Group

    @staticmethod
    def apply(conn, inp, change) -> _Group:
        name = _group(conn, inp.group_id)["name"]
        delete_group(conn, inp.group_id)
        change.summary = f"Deleted the group {in_summary(name)}"
        return _Group(group_id=inp.group_id)


@action(name="add_to_group", effect="write", summary="Add a transaction to a group",
        tier="change", destructive=False, idempotent=True, always=True)
class AddToGroup:
    class Input(ActionInput):
        group_id: str = Field(description="A group's id, from list_groups")
        transaction_id: str = Field(description="A transaction's id, from search_payments")
        role: Role | None = Field(None, description="Whether this side paid, received or covers part")
        people: list[str] = Field([], description="The people it concerns: ids from list_people, or names")
        txn_type: GroupType | None = Field(None, description="What kind of shared money this is")

    Output = _Member

    @staticmethod
    def apply(conn, inp, change) -> _Member:
        name = _group(conn, inp.group_id)["name"]
        refuse_closed_payments(conn, [inp.transaction_id], action="add it to a group")
        payee = payee_of(conn, inp.transaction_id)
        other = group_of_transaction(conn, inp.transaction_id, exclude_group_id=inp.group_id)
        if other:
            raise ActionError("conflict", f"That transaction is already in {other['name']}. Remove it there first.")
        add_member(
            conn, inp.group_id, inp.transaction_id, inp.role, inp.people or None, txn_type=inp.txn_type)
        change.summary = f"Added {in_summary(payee)} to {in_summary(name)}"
        return _Member(group_id=inp.group_id, transaction_id=inp.transaction_id)


@action(name="update_group_member", effect="write", summary="Change one transaction's part in a group",
        tier="change", destructive=False, idempotent=True, always=True)
class UpdateGroupMember:
    unclearable = {
        field: f"{word} cannot be cleared. Take the transaction out of the group and add it again."
        for field, word in (("role", "A role"), ("txn_type", "A type"))}

    class Input(ActionInput):
        group_id: str = Field(description="A group's id, from list_groups")
        transaction_id: str = Field(description="A transaction in the group, from get_group")
        people: list[str] | None = Field(
            None, description="The people it concerns. Left out: unchanged; an empty list clears them")
        labels: list[str] | None = Field(
            None, description="Words on this member. Left out: unchanged; an empty list clears them")
        txn_type: GroupType | None = Field(None, description="What kind of shared money this is")
        role: Role | None = Field(None, description="Whether this side paid, received or covers part")

    Output = _Member

    @staticmethod
    def apply(conn, inp, change) -> _Member:
        name = _group(conn, inp.group_id)["name"]
        if inp.txn_type is not None:
            refuse_closed_payments(conn, [inp.transaction_id], action="change this transaction's type")
        if update_member(
            conn, inp.group_id, inp.transaction_id, inp.people, inp.labels, inp.txn_type, inp.role
        ):
            change.summary = f"Changed {in_summary(payee_of(conn, inp.transaction_id))} in {in_summary(name)}"
        return _Member(group_id=inp.group_id, transaction_id=inp.transaction_id)


@action(name="remove_from_group", effect="write", summary="Take a transaction out of a group",
        tier="change", destructive=True, idempotent=True, always=True)
class RemoveFromGroup:
    class Input(ActionInput):
        group_id: str = Field(description="A group's id, from list_groups")
        transaction_id: str = Field(description="A transaction in the group, from get_group")

    Output = _Member

    @staticmethod
    def apply(conn, inp, change) -> _Member:
        refuse_closed_payments(conn, [inp.transaction_id], action="take it out of the group")
        group = get_group(conn, inp.group_id)
        if not group or not remove_member(conn, inp.group_id, inp.transaction_id):
            raise ActionError("not_found", "Member not found")
        change.summary = f"Took {in_summary(payee_of(conn, inp.transaction_id))} out of {in_summary(group['name'])}"
        return _Member(group_id=inp.group_id, transaction_id=inp.transaction_id)
