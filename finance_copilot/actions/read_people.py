"""Reads about people and the groups of payments shared with them."""
from __future__ import annotations

import sqlite3
from typing import Literal
from urllib.parse import quote

from pydantic import BaseModel, Field

from finance_copilot.actions.errors import ActionError
from finance_copilot.actions.filters import Text, TransactionFilter, ledger_link
from finance_copilot.actions.registry import ActionInput, action
from finance_copilot.actions.results import (
    DEFAULT_ROWS,
    Limit,
    MoneyFacts,
    Result,
    capped,
    direction_of,
)
from finance_copilot.db.queries.groups import (
    get_group,
    list_groups_with_summary,
    list_members_for_group,
    people_with_standing,
)
from finance_copilot.db.queries.payee import with_payee

_BALANCE = "What they owe the user. Negative: the user owes them"


class PeopleFacts(MoneyFacts):
    count: int
    owed_to_you: float
    you_owe: float


class PersonRow(BaseModel):
    id: str
    name: str
    relationship: str | None
    match: str | None = Field(description="What their transactions are recognised by. None: no transactions are matched")
    balance: float = Field(description=_BALANCE)
    payments: int
    sent: float = Field(description="Paid to them, over all time. Not a balance")
    received: float


def _person_row(p: dict) -> PersonRow:
    return PersonRow(
        id=p["id"], name=p["name"], relationship=p["relationship"], match=p["upi"], balance=p["balance"],
        payments=p["stats"]["matched"], sent=p["stats"]["sent"], received=p["stats"]["received"],
    )


@action(name="list_people", effect="read", summary="People, and what each owes the user or is owed")
class ListPeople:
    class Input(ActionInput):
        pass

    Output = Result[PeopleFacts, PersonRow]

    @staticmethod
    def run(conn: sqlite3.Connection, inp: Input) -> Output:
        rows = [_person_row(p) for p in people_with_standing(conn)]
        return ListPeople.Output(
            facts=PeopleFacts(
                count=len(rows),
                owed_to_you=round(sum(r.balance for r in rows if r.balance > 0), 2),
                you_owe=round(-sum(r.balance for r in rows if r.balance < 0), 2),
            ),
            **capped(rows), link="#/people",
        )


class PersonFacts(MoneyFacts, PersonRow):
    pass


class PersonGroupRow(BaseModel):
    group_id: str
    group: str
    balance: float = Field(description=_BALANCE)


@action(name="get_person", effect="read", summary="One person: their balance, the groups that make it up, and what was sent and received")
class GetPerson:
    class Input(ActionInput):
        id: Text = Field(description="A person's id, from list_people")

    Output = Result[PersonFacts, PersonGroupRow]

    @staticmethod
    def run(conn: sqlite3.Connection, inp: Input) -> Output:
        person = next((p for p in people_with_standing(conn) if p["id"] == inp.id), None)
        if person is None:
            raise ActionError("not_found", f"There is no person with the id {inp.id!r}. list_people has them.")
        rows = [
            PersonGroupRow(group_id=g["group_id"], group=g["group_name"], balance=g["net"])
            for g in person["balance_by_group"]
        ]
        link = "#/people"
        if (person["upi"] or "").strip():
            link, _ = ledger_link(conn, TransactionFilter(person=person["id"]))
        return GetPerson.Output(facts=PersonFacts(**_person_row(person).model_dump()), **capped(rows), link=link)


class GroupsFacts(BaseModel):
    count: int


class GroupRow(BaseModel):
    id: str
    name: str
    note: str | None
    payments: int
    first_date: str | None
    last_date: str | None
    spent: float
    received: float
    your_share: float = Field(description="What the group cost the user, after what came back and what is still owed")
    owed_to_you: float
    you_owe: float


def _group_row(g: dict) -> GroupRow:
    s = g["summary"]
    return GroupRow(
        id=g["id"], name=g["name"], note=g["note"], payments=s["member_count"],
        first_date=s["first_date"], last_date=s["last_date"], spent=s["spend"], received=s["received"],
        your_share=s["your_share"], owed_to_you=s["owed_to_you"]["total"], you_owe=s["you_owe"]["total"],
    )


@action(name="list_groups", effect="read", summary="Groups of shared transactions, with the user's share and what is owed in each")
class ListGroups:
    class Input(ActionInput):
        pass

    class Facts(MoneyFacts, GroupsFacts):
        pass

    Output = Result[Facts, GroupRow]

    @staticmethod
    def run(conn: sqlite3.Connection, inp: Input) -> Output:
        rows = [_group_row(g) for g in list_groups_with_summary(conn)]
        return ListGroups.Output(facts=ListGroups.Facts(count=len(rows)), **capped(rows), link="#/people/groups")


class Owes(BaseModel):
    person: str
    balance: float = Field(description=_BALANCE)


class GroupFacts(MoneyFacts, GroupRow):
    settle_up: list[Owes]


class MemberRow(BaseModel):
    payment_id: str
    date: str
    payee: str
    note: str | None
    amount: float
    direction: Literal["in", "out"]
    type: str | None = Field(description="split, reimbursement, refund, transfer or event")
    people: list[str]


@action(name="get_group", effect="read", summary="One group: its transactions, who shared each, and who owes what")
class GetGroup:
    class Input(ActionInput):
        id: Text = Field(description="A group's id, from list_groups")
        limit: Limit = DEFAULT_ROWS

    Output = Result[GroupFacts, MemberRow]

    @staticmethod
    def run(conn: sqlite3.Connection, inp: Input) -> Output:
        if get_group(conn, inp.id) is None:
            raise ActionError("not_found", f"There is no group with the id {inp.id!r}. list_groups has them.")
        group = next(g for g in list_groups_with_summary(conn) if g["id"] == inp.id)
        names = {r["id"]: r["name"] for r in conn.execute("SELECT id, name FROM people")}
        rows = [
            MemberRow(
                payment_id=m["id"], date=m["txn_date"], payee=m["payee"], note=m["note"], amount=m["amount"],
                direction=direction_of(m), type=m["txn_type"], people=[names.get(p, p) for p in m["people"]],
            )
            for m in with_payee(conn, list_members_for_group(conn, inp.id))
        ]
        return GetGroup.Output(
            facts=GroupFacts(
                **_group_row(group).model_dump(),
                settle_up=[Owes(person=s["name"], balance=s["net"]) for s in group["summary"]["settle_up"]],
            ),
            **capped(rows, inp.limit), link=f"#/people/groups?group={quote(inp.id, safe='')}",
        )
