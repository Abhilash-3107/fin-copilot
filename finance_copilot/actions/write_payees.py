"""The name of a payee, shared by every transaction to it."""
from __future__ import annotations

from pydantic import BaseModel, Field, field_validator

from finance_copilot.actions.errors import ActionError
from finance_copilot.actions.registry import ActionInput, action, in_summary, validate
from finance_copilot.actions.write_common import payee_of
from finance_copilot.db.queries.payee import MAX_NAME_LENGTH, set_payee_name


@action(name="rename_payee", effect="write", summary="Name a payee, for every transaction to it",
        tier="change", destructive=False, idempotent=True, always=True)
class RenamePayee:
    class Input(ActionInput):
        transaction_id: str = Field(description="Any transaction to the payee, from search_payments")
        name: str | None = Field(None, description="The new name. null or blank goes back to the printed name")

        @field_validator("name")
        @classmethod
        def _cap(cls, value):
            if value is not None and len(value.strip()) > MAX_NAME_LENGTH:
                raise ValueError(f"must be at most {MAX_NAME_LENGTH} characters")
            return value

    class AgentInput(ActionInput):
        transaction_id: str = Field(description="Any transaction to the payee, from search_payments")
        name: str = Field(description="The new name. Empty text goes back to the printed name")

    needed = {"name": "name is needed. Send empty text to clear it."}

    @staticmethod
    def from_agent(conn, inp) -> RenamePayee.Input:
        return validate(RenamePayee.Input, inp.model_dump())

    class Output(BaseModel):
        transaction_id: str

    @staticmethod
    def apply(conn, inp, change) -> RenamePayee.Output:
        row = conn.execute(
            "SELECT counterparty_key FROM transactions WHERE id = ?", (inp.transaction_id,)).fetchone()
        if row is None:
            raise ActionError("not_found", "Transaction not found")
        key = row["counterparty_key"]
        if key is None:
            raise ActionError("conflict", "This transaction has no payee to rename.")
        was = payee_of(conn, inp.transaction_id)
        set_payee_name(conn, key, inp.name)
        now = conn.execute("SELECT name FROM payee_names WHERE counterparty_key = ?", (key,)).fetchone()
        change.summary = f"Named the payee {in_summary(was)} as {in_summary(now['name'])}" if now \
            else f"Removed the payee name {in_summary(was)}"
        return RenamePayee.Output(transaction_id=inp.transaction_id)
