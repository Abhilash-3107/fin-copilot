"""What an account is called."""
from __future__ import annotations

from pydantic import BaseModel, Field

from finance_copilot.actions.errors import ActionError
from finance_copilot.actions.registry import ActionInput, action, in_summary
from finance_copilot.db.queries.accounts import (
    NAME_MAX_LENGTH,
    account_labels,
    get_account,
    set_account_name,
)


@action(name="rename_account", effect="write", summary="Name an account",
        tier="change", destructive=False, idempotent=True, always=True)
class RenameAccount:
    class Input(ActionInput):
        account_id: str = Field(description="An account's id, from list_accounts")
        name: str = Field(description="The new name. Blank goes back to the bank and last digits")

    class Output(BaseModel):
        account_id: str

    @staticmethod
    def apply(conn, inp, change) -> RenameAccount.Output:
        name = inp.name.strip()
        if len(name) > NAME_MAX_LENGTH:
            raise ActionError("invalid_input", f"An account name can be at most {NAME_MAX_LENGTH} characters.")
        if get_account(conn, inp.account_id) is None:
            raise ActionError("not_found", "Account not found")
        was = account_labels(conn)[inp.account_id]
        set_account_name(conn, inp.account_id, name)
        now = account_labels(conn)[inp.account_id]
        change.summary = f"Named {in_summary(was)} as {in_summary(now)}" if name else f"Removed the account name {in_summary(was)}"
        return RenameAccount.Output(account_id=inp.account_id)
