"""What an action says when it cannot answer."""
from __future__ import annotations


class ActionError(Exception):
    """A call that cannot be answered as asked. `message` is written for whoever made the
    call, a person or a model, and says what to do differently.

    code: `unknown_action`, `invalid_input` or `not_found`."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
        self.message = message
