"""Writes to one transaction's own words: its name and its note."""
from __future__ import annotations

from pydantic import BaseModel, Field, field_validator

from finance_copilot.actions.errors import ActionError
from finance_copilot.actions.registry import ActionInput, action, in_summary, validate
from finance_copilot.db.queries.payee import (
    MAX_NAME_LENGTH,
    MAX_NOTE_LENGTH,
    set_payment_name,
    set_payment_note,
    with_payee,
)


class _One(ActionInput):
    transaction_id: str = Field(description="A transaction's id, from search_payments")


class _Changed(BaseModel):
    transaction_id: str


def _within(value: str | None, cap: int) -> str | None:
    """The cap is on what gets stored: the trimmed text, counted in characters."""
    if value is not None and len(value.strip()) > cap:
        raise ValueError(f"must be at most {cap} characters")
    return value


def _transaction(conn, transaction_id: str) -> dict:
    """The transaction with what it is called now, for the change's summary."""
    row = conn.execute("SELECT * FROM transactions WHERE id = ?", (transaction_id,)).fetchone()
    if row is None:
        raise ActionError("not_found", "Transaction not found")
    return with_payee(conn, [dict(row)])[0]


@action(name="rename_transaction", effect="write", summary="Name one transaction",
        tier="change", destructive=False, idempotent=True, always=True)
class RenameTransaction:
    class Input(_One):
        name: str | None = Field(None, description="The new name. null or blank goes back to the payee's name")

        @field_validator("name")
        @classmethod
        def _cap(cls, value):
            return _within(value, MAX_NAME_LENGTH)

    class AgentInput(_One):
        name: str = Field(description="The new name. Empty text goes back to the payee's name")

    needed = {"name": "name is needed. Send empty text to clear it."}
    Output = _Changed

    @staticmethod
    def from_agent(conn, inp) -> RenameTransaction.Input:
        return validate(RenameTransaction.Input, inp.model_dump())

    @staticmethod
    def apply(conn, inp, change) -> _Changed:
        was = _transaction(conn, inp.transaction_id)["payee"]
        set_payment_name(conn, inp.transaction_id, inp.name)
        now = _transaction(conn, inp.transaction_id)
        if now["display_name"]:
            change.summary = f"Named {in_summary(was)} as {in_summary(now['payee'])}"
        else:
            change.summary = f"Removed the name {in_summary(was)}"
        return _Changed(transaction_id=inp.transaction_id)


@action(name="add_note", effect="write", summary="Write, change or clear the note on one transaction",
        tier="change", destructive=False, idempotent=True, always=True)
class AddNote:
    class Input(_One):
        note: str | None = Field(None, description="The note. null or blank clears it")

        @field_validator("note")
        @classmethod
        def _cap(cls, value):
            return _within(value, MAX_NOTE_LENGTH)

    class AgentInput(_One):
        note: str = Field(description="The note. Empty text clears it")

    needed = {"note": "note is needed. Send empty text to clear it."}
    Output = _Changed

    @staticmethod
    def from_agent(conn, inp) -> AddNote.Input:
        return validate(AddNote.Input, inp.model_dump())

    @staticmethod
    def apply(conn, inp, change) -> _Changed:
        was = _transaction(conn, inp.transaction_id)
        set_payment_note(conn, inp.transaction_id, inp.note)
        now = _transaction(conn, inp.transaction_id)
        if not now["note_is_yours"]:
            change.summary = f"Removed the note on {in_summary(now['payee'])}"
        else:
            verb = "Changed" if was["note_is_yours"] else "Added"
            change.summary = f"{verb} a note on {in_summary(now['payee'])}"
        return _Changed(transaction_id=inp.transaction_id)
