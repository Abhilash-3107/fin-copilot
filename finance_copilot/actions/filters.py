"""TransactionFilter: which payments, in the words a person would use.

The one typed filter: actions take it, the transactions API builds it for its newer
parameters, and both hand it to the same WHERE clause
(db/queries/transactions._filter_conditions) through `query`. `ledger_link` turns it into
the Ledger address that shows the same payments.
"""
from __future__ import annotations

import calendar
import re
import sqlite3
from datetime import date
from typing import Annotated, Literal
from urllib.parse import urlencode

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    StringConstraints,
    ValidationError,
    field_validator,
    model_validator,
)

from finance_copilot.actions.errors import ActionError
from finance_copilot.db.connection import fold
from finance_copilot.db.queries.common import UNCATEGORIZED
from finance_copilot.db.queries.months import MONTH_PATTERN
from finance_copilot.db.queries.people import get_person
from finance_copilot.db.queries.transactions import payee_keys_matching

Text = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=200)]
Month = Annotated[str, StringConstraints(pattern=MONTH_PATTERN)]


class _Part(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True)


class Period(_Part):
    """One of: a month, a financial year, or a range of days (either end may be left open)."""

    month: Month | None = Field(None, description="YYYY-MM")
    start: date | None = Field(None, alias="from", description="YYYY-MM-DD, included")
    end: date | None = Field(None, alias="to", description="YYYY-MM-DD, included")
    financial_year: int | None = Field(
        None, ge=1990, le=2100,
        description="Indian, by its first year: 2026 is April 2026 to March 2027",
    )

    @field_validator("month", "start", "end", mode="wrap")
    @classmethod
    def _written(cls, value, handler, info):
        try:
            return handler(value)
        except ValidationError:
            form = "YYYY-MM" if info.field_name == "month" else "YYYY-MM-DD"
            raise ValueError(f"write it as {form}") from None

    @model_validator(mode="after")
    def _one_kind(self):
        kinds = [self.month is not None, self.financial_year is not None,
                 self.start is not None or self.end is not None]
        if sum(kinds) != 1:
            raise ValueError("give a month, a financial_year, or from and to, and only one of the three, "
                             "or leave period out")
        if self.start and self.end and self.start > self.end:
            raise ValueError("from is after to")
        return self

    def bounds(self) -> tuple[str | None, str | None]:
        """(first day, last day) as ISO dates; None for an open end."""
        if self.month:
            year, month = int(self.month[:4]), int(self.month[5:7])
            return f"{self.month}-01", f"{self.month}-{calendar.monthrange(year, month)[1]:02d}"
        if self.financial_year:
            return f"{self.financial_year}-04-01", f"{self.financial_year + 1}-03-31"
        return (self.start.isoformat() if self.start else None, self.end.isoformat() if self.end else None)

    def as_month(self) -> str | None:
        """The calendar month this period is exactly, however it was given."""
        first, last = self.bounds()
        if not (first and last and re.match(MONTH_PATTERN, first[:7])):
            return None
        year, month = int(first[:4]), int(first[5:7])
        whole = (f"{first[:7]}-01", f"{first[:7]}-{calendar.monthrange(year, month)[1]:02d}")
        return first[:7] if (first, last) == whole else None


class AmountRange(_Part):
    min: float | None = Field(None, ge=0, description="Rupees, included")
    max: float | None = Field(None, ge=0, description="Rupees, included")

    @model_validator(mode="after")
    def _in_order(self):
        if self.min is not None and self.max is not None and self.min > self.max:
            raise ValueError("min is more than max")
        return self


class TransactionFilter(_Part):
    """Which payments. Every field given has to hold; in a field that takes a list, any one
    of its values is enough. A field left out, null or an empty list does not limit anything."""

    period: Period | None = Field(None, description="Only one of month, financial_year, or from and to. Left out: all time")
    accounts: list[Text] | None = Field(None, description="Ids from list_accounts")
    direction: Literal["in", "out"] | None = Field(None, description="Money in or out")
    categories: list[Text] | None = Field(
        None, description=f"Names from list_categories; {UNCATEGORIZED} is unsorted"
    )
    subcategories: list[Text] | None = Field(
        None, description="Names; Other also matches no subcategory"
    )
    payee: Text | None = Field(None, description="Part of the name of who was paid, or who paid")
    person: Text | None = Field(None, description="An id from list_people: only those added in People")
    text: Text | None = Field(None, description="Part of a note or bank line")
    amount: AmountRange | None = Field(None, description="min must not be above max")
    state: Literal["sorted", "unsorted", "guessed"] | None = Field(
        None,
        description="Leave out unless asked: it hides the rest. unsorted: no category; guessed: a guess to "
                    "check; sorted: the others",
    )
    tags: list[Text] | None = Field(None, description="Tags")

    def query(self, conn: sqlite3.Connection) -> dict:
        """This filter as the keywords list_transactions and summarize_transactions take.

        Names are matched whatever their case. An account, person or category the ledger
        does not have raises ActionError: a total of zero would read as an answer."""
        out: dict = {}
        if self.period:
            out["start"], out["end"] = self.period.bounds()
        if self.accounts:
            known = {r[0] for r in conn.execute("SELECT id FROM accounts")}
            for account in self.accounts:
                if account not in known:
                    raise ActionError("not_found", f"There is no account with the id {account!r}. list_accounts has them.")
            out["account_ids"] = self.accounts
        if self.categories:
            out["categories"] = _known_names(conn, self.categories, "category", "parent_id IS NULL", UNCATEGORIZED)
        if self.subcategories:
            out["subcategories"] = _known_names(conn, self.subcategories, "subcategory", "parent_id IS NOT NULL", "Other")
        if self.person:
            # A person with nothing to match on has no payments; "" would mean no filter.
            out["person_token"] = _match_text(conn, self.person) or _MATCHES_NOTHING
        if self.amount:
            out["min_amount"], out["max_amount"] = self.amount.min, self.amount.max
        for name in ("direction", "payee", "text", "state", "tags"):
            if getattr(self, name):
                out[name] = getattr(self, name)
        return out


# people.matched_transaction_ids matches whole words from their start, or "@" handles.
_MATCHES_NOTHING = "\x00@"


def _match_text(conn: sqlite3.Connection, person_id: str) -> str | None:
    person = get_person(conn, person_id)
    if person is None:
        raise ActionError("not_found", f"There is no person with the id {person_id!r}. list_people has them.")
    return (person["upi"] or "").strip() or None


def _known_names(conn: sqlite3.Connection, asked: list[str], column: str, level: str, always: str) -> list[str]:
    """The names as the ledger spells them: the ones in the category list, the ones payments
    still carry, and `always`."""
    spelled = {fold(always): always}
    for row in conn.execute(
        f"SELECT DISTINCT {column} FROM annotations WHERE {column} IS NOT NULL "
        f"UNION SELECT name FROM categories WHERE {level}"
    ):
        spelled.setdefault(fold(row[0]), row[0])
    names = []
    for name in asked:
        if fold(name) not in spelled:
            raise ActionError("not_found", f"There is no {column} called {name!r}. list_categories has the names.")
        names.append(spelled[fold(name)])
    return names


# A link with more payees than this is no longer a readable address.
_MAX_LINK_PAYEES = 20


def ledger_link(conn: sqlite3.Connection, wanted: TransactionFilter) -> tuple[str, list[str]]:
    """(link, omitted): the Ledger address for this filter, in the parameters the Ledger
    reads (ui/src/lib/txnLink.js), and the filter's fields that address cannot carry.
    With nothing omitted it opens exactly the filter's payments; otherwise it opens more
    (or, for `payee` and `text`, which fall back to the search box, close to the same)."""
    query = wanted.query(conn)
    params: list[tuple[str, str]] = []
    omitted: list[str] = []

    # The Ledger keeps the month it last showed, so "every month" has to be said.
    month = wanted.period.as_month() if wanted.period else "all"
    params.append(("month", month or "all"))
    if month is None:
        omitted.append("period")
    if wanted.accounts:
        if len(set(wanted.accounts)) == 1:
            params.append(("account", wanted.accounts[0]))
        else:
            omitted.append("accounts")

    categories = query.get("categories")
    if wanted.state == "unsorted" and not categories:
        # The same payments under another name (common.unsorted_sql).
        params.append(("category", UNCATEGORIZED))
    elif wanted.state:
        omitted.append("state")
    if categories:
        if any("," in name for name in categories):  # the address separates them with commas
            omitted.append("categories")
        else:
            params.append(("category", ",".join(categories)))

    if wanted.person:
        token = _match_text(conn, wanted.person)
        if token:
            params.append(("person", token))
        else:
            omitted.append("person")
    search = None
    if wanted.payee:
        keys = payee_keys_matching(conn, wanted.payee)
        if keys and len(keys) <= _MAX_LINK_PAYEES:
            params += [("payee_key", key) for key in keys]
        else:
            search = wanted.payee
            omitted.append("payee")
    if wanted.text:
        search = wanted.text
        omitted.append("text")
    if search:
        params.append(("q", search))
    for name in ("direction", "subcategories", "tags"):
        if getattr(wanted, name):
            omitted.append(name)
    if wanted.amount and (wanted.amount.min is not None or wanted.amount.max is not None):
        omitted.append("amount")
    return "#/transactions?" + urlencode(params), omitted
