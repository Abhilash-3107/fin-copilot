"""What every read action returns: facts, rows, more, link, ref."""
from __future__ import annotations

import sqlite3
from typing import Annotated, Generic, Literal, TypeVar

import ulid
from pydantic import AfterValidator, BaseModel, Field

from finance_copilot.db.queries.accounts import with_account
from finance_copilot.db.queries.common import UNCATEGORIZED
from finance_copilot.db.queries.payee import with_payee

DEFAULT_ROWS = 20
MAX_ROWS = 100

Limit = Annotated[int, Field(ge=1, le=MAX_ROWS, description="Most rows: 20 unless given, at most 100")]

F = TypeVar("F", bound=BaseModel)
R = TypeVar("R", bound=BaseModel)


class MoneyFacts(BaseModel):
    """Facts that include amounts say what the amounts are in."""

    currency: Literal["INR"] = "INR"


def _with_zone(at: str) -> str:
    return f"{at.replace(' ', 'T', 1)}Z" if len(at) == len("2026-12-24 16:44:06") and " " in at else at


# A stored time, which is UTC, saying so: a model took 16:44 for the person's own clock.
UtcTime = Annotated[str, AfterValidator(_with_zone)]


class Result(BaseModel, Generic[F, R]):
    """`facts` are about everything the question covers, never only the rows returned, and
    are the figures to quote. `rows` are capped, and `more` is how many were left out.
    `link` opens the same thing in the app. `link_omits` names the arguments the
    linked screen cannot open yet: when it is not empty, the link does not show exactly this."""

    facts: F
    rows: list[R]
    more: int = 0
    link: str | None = None
    link_omits: list[str] = Field(default_factory=list)
    ref: str = Field(default_factory=lambda: f"r_{ulid.ULID()}")


def capped(rows: list, limit: int = MAX_ROWS) -> dict:
    """The `rows` and `more` of a Result, from every row there is."""
    return {"rows": rows[:limit], "more": max(0, len(rows) - limit)}


class PaymentRow(BaseModel):
    id: str
    date: str
    payee: str
    note: str | None
    amount: float
    direction: Literal["in", "out"]
    category: str
    subcategory: str | None
    account: str | None


def direction_of(row: dict) -> str:
    return "out" if row["debit_credit"] == "debit" else "in"


def payment_fields(conn: sqlite3.Connection, rows: list[dict]) -> list[dict]:
    """PaymentRow's fields for payments listed with their annotation, in the words the
    Ledger uses. The category is the one the payment counts under."""
    with_payee(conn, with_account(conn, rows))
    return [
        {
            "id": r["id"], "date": r["txn_date"], "payee": r["payee"], "note": r["note"],
            "amount": r["amount"], "direction": direction_of(r),
            "category": UNCATEGORIZED if r["waiting_on_pair"] else r["category"] or UNCATEGORIZED,
            "subcategory": None if r["waiting_on_pair"] else r["subcategory"],
            "account": r["account_label"],
        }
        for r in rows
    ]
