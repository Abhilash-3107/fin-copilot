"""What an action says when it cannot answer."""
from __future__ import annotations


class ActionError(Exception):
    """A call that cannot be answered as asked. `message` is written for whoever made the
    call, a person or a model, and says what to do differently.

    code: `unknown_action`, `invalid_input`, `not_found`, `conflict` (the ledger is not in a
    state that allows it) or `month_closed`. `stale` only ends an approval: what was asked
    about had moved. `extra` is added to the API's answer."""

    def __init__(self, code: str, message: str, **extra):
        super().__init__(message)
        self.code = code
        self.message = message
        self.extra = extra
