"""Closing and reopening a month."""
from __future__ import annotations

import json
from typing import Annotated

from pydantic import BaseModel, Field

from finance_copilot.actions.errors import ActionError
from finance_copilot.actions.registry import ActionInput, action
from finance_copilot.db.queries.months import (
    MONTH_PATTERN,
    close_month,
    closed_months,
    figures,
    month_label,
    month_state,
    reopen_month,
)

Month = Annotated[str, Field(pattern=MONTH_PATTERN, description="The month, as YYYY-MM")]

# A month's own figures. The rest of a snapshot compares it with other months.
_OWN_FIGURES = ("verdict", "categories", "breakdown")
_COMPARED = frozenset({"prev", "prev_net", "delta"})


class _Month(BaseModel):
    month: str


@action(name="close_month", effect="write", summary="Close a month",
        tier="change", destructive=False, idempotent=True)
class CloseMonth:
    class Input(ActionInput):
        month: Month

    Output = _Month

    @staticmethod
    def apply(conn, inp, change) -> _Month:
        close_month(conn, inp.month)
        change.summary = f"Closed {month_label(inp.month)}"
        return _Month(month=inp.month)


def _agree(old, new) -> bool:
    """Do two figures say the same? Only the keys both have are compared, at every level:
    a snapshot written by another version is not refused for its shape."""
    if isinstance(old, dict) and isinstance(new, dict):
        return all(_agree(old[k], new[k]) for k in old.keys() & new.keys() if k not in _COMPARED)
    if isinstance(old, list) and isinstance(new, list):
        return len(old) == len(new) and all(map(_agree, old, new))
    return old == new


def _own(found: dict | None) -> dict | None:
    # Through JSON, as the snapshot went.
    return None if found is None else json.loads(json.dumps({k: found[k] for k in _OWN_FIGURES if k in found}))


@action(name="reopen_month", effect="write", summary="Reopen a closed month",
        tier="change", destructive=False, idempotent=True)
class ReopenMonth:
    class Input(ActionInput):
        month: Month

    Output = _Month

    @staticmethod
    def apply(conn, inp, change) -> _Month:
        reopen_month(conn, inp.month)
        change.summary = f"Reopened {month_label(inp.month)}"
        return _Month(month=inp.month)

    @staticmethod
    def check_undo(conn, record) -> None:
        """The snapshot goes back only while it still tells the truth about the month."""
        from finance_copilot.changes import store

        month = record.input["month"]
        if month in closed_months(conn):
            return  # closed again since: the undo itself finds nothing to put back
        snapshot = next(
            json.loads(e.before["summary"]) for e in store.entries_of(conn, record.id) if e.table == "month_closes")
        unchanged = _agree(_own(snapshot["figures"]), _own(figures(conn, month)))
        if not unchanged or month_state(conn, month)["state"] != "ready":
            name = month_label(month)
            raise ActionError(
                "conflict",
                f"{name} has changed since it was reopened, so it can't be closed as it was. Close {name} again.",
            )
