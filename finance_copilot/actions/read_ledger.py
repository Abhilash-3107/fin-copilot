"""Reads about the ledger itself: its categories, accounts, rules, sort queue and months."""
from __future__ import annotations

import sqlite3
from datetime import date, timedelta
from itertools import groupby
from typing import Literal

from pydantic import BaseModel, Field

from finance_copilot.actions.filters import Month
from finance_copilot.actions.registry import ActionInput, action
from finance_copilot.actions.results import (
    DEFAULT_ROWS,
    Limit,
    MoneyFacts,
    Result,
    UtcTime,
    capped,
    direction_of,
)
from finance_copilot.db.queries.accounts import list_accounts
from finance_copilot.db.queries.annotations import list_review_queue, queue_counts
from finance_copilot.db.queries.app_settings import get_confidence_threshold
from finance_copilot.db.queries.categories import get_category_tree
from finance_copilot.db.queries.coverage import covered_ranges, statement_spans
from finance_copilot.db.queries.learned_rules import list_learned_rules
from finance_copilot.db.queries.months import month_state, open_steps
from finance_copilot.db.queries.payee import payee_groups, payee_labels, with_payee
from finance_copilot.db.queries.review_policies import list_policies
from finance_copilot.db.queries.taxonomy import taxonomy_health
from finance_copilot.db.queries.transactions import statement_balance_checks
from finance_copilot.db.queries.user_rules import list_user_rules
from finance_copilot.pipeline.review_queue import group_review_queue
from finance_copilot.pipeline.suggestions import attach_suggestions


class Count(BaseModel):
    count: int


class CategoryRow(BaseModel):
    id: str
    name: str
    subcategories: list[str]
    subcategory_ids: dict[str, str] = Field(description="Each subcategory's id, by name")
    missing_subcategories: list[str] = Field(
        description="Names transactions are filed under that are not in the list: map_orphan files them")


@action(name="list_categories", effect="read", summary="Every category with its subcategories")
class ListCategories:
    class Input(ActionInput):
        pass

    Output = Result[Count, CategoryRow]

    @staticmethod
    def run(conn: sqlite3.Connection, inp: Input) -> Output:
        tree = get_category_tree(conn)
        orphans = taxonomy_health(conn)["orphans"]
        rows = []
        for top in (c for c in tree if c["parent_id"] is None):
            under = [c for c in tree if c["parent_id"] == top["id"]]
            rows.append(CategoryRow(
                id=top["id"], name=top["name"], subcategories=[c["name"] for c in under],
                subcategory_ids={c["name"]: c["id"] for c in under},
                missing_subcategories=[o["subcategory"] for o in orphans if o["category_id"] == top["id"]]))
        return ListCategories.Output(facts=Count(count=len(rows)), **capped(rows), link="#/settings/categories")


class Stretch(BaseModel):
    """Days, both ends included."""

    start: str = Field(serialization_alias="from")
    end: str = Field(serialization_alias="to")


class StatementFile(BaseModel):
    id: str
    covers: Stretch | None
    transactions: int


class AccountRow(BaseModel):
    id: str
    name: str
    bank: str
    number_ends: str | None
    statements: int
    statement_files: list[StatementFile] = Field(description="Each statement, with the id the changes take")
    balance: float | None
    balance_as_of: str | None
    covered: list[Stretch] = Field(description="The days its statements cover")
    gaps: list[Stretch] = Field(description="Days missing between them")
    balanced: bool | None = Field(
        description="Whether every statement's running balance adds up. None: they print no balances to check"
    )


class AccountsFacts(MoneyFacts, Count):
    total_balance: float | None = Field(
        description="What the balances add up to. None when an account has no balance")
    total_balance_as_of: str | None = Field(description="The oldest date among those balances")
    without_balance: list[str] = Field(description="The accounts with no known balance")


def _gaps(covered: list[tuple[str, str]]) -> list[Stretch]:
    return [
        Stretch(start=(date.fromisoformat(before[1]) + timedelta(days=1)).isoformat(),
                end=(date.fromisoformat(after[0]) - timedelta(days=1)).isoformat())
        for before, after in zip(covered, covered[1:], strict=False)
    ]


@action(
    name="list_accounts", effect="read",
    summary="Accounts with latest known balance and date, their total, statement days, "
            "gaps, and whether balances add up",
)
class ListAccounts:
    class Input(ActionInput):
        pass

    Output = Result[AccountsFacts, AccountRow]

    @staticmethod
    def run(conn: sqlite3.Connection, inp: Input) -> Output:
        spans, checks = statement_spans(conn), statement_balance_checks(conn)
        files: dict[str, list[StatementFile]] = {}
        for s in conn.execute(
            "SELECT s.id, s.account_id, s.period_start, s.period_end, COUNT(t.id) AS n FROM statements s "
            "LEFT JOIN transactions t ON t.statement_id = s.id GROUP BY s.id ORDER BY s.period_start, s.id"
        ):
            covers = Stretch(start=s["period_start"], end=s["period_end"]) if s["period_start"] else None
            files.setdefault(s["account_id"], []).append(
                StatementFile(id=s["id"], covers=covers, transactions=s["n"]))
        rows = []
        for a in list_accounts(conn):
            mine = spans.get(a["id"], [])
            covered = covered_ranges(mine, mine[0]["start"], max(s["end"] for s in mine)) if mine else []
            checked = [checks[s["id"]]["balanced"] for s in mine if checks[s["id"]]["checked"]]
            rows.append(AccountRow(
                id=a["id"], name=a["account_label"], bank=a["bank_name"], number_ends=a["account_ref_last4"],
                statements=a["statement_count"],
                statement_files=files.get(a["id"], []), balance=a["balance"], balance_as_of=a["balance_as_of"],
                covered=[Stretch(start=start, end=end) for start, end in covered], gaps=_gaps(covered),
                balanced=all(checked) if checked else None,
            ))
        without = [r.name for r in rows if r.balance is None]
        total = None if without or not rows else round(sum(r.balance for r in rows), 2)
        facts = AccountsFacts(
            count=len(rows), total_balance=total, without_balance=without,
            total_balance_as_of=None if total is None else min(r.balance_as_of for r in rows))
        return ListAccounts.Output(facts=facts, **capped(rows), link="#/statements")


class RulesFacts(BaseModel):
    your_rules: int
    remembered_payees: int
    small_payment_rules: int


class RuleRow(BaseModel):
    kind: Literal["your_rule", "remembered_payee", "small_payments"]
    id: str | None = Field(description="A rule's id. None for a remembered payee")
    matches: str = Field(description="The words the rule looks for, the payee, or what small payments it sorts")
    payee_key: str | None = Field(None, description="What forget_payee takes, for a remembered payee")
    max_amount: float | None = Field(None, description="For small_payments: the largest payment it sorts")
    category: str
    subcategory: str | None
    direction: Literal["in", "out"] | None = Field(description="The transactions it is for. None: both")
    enabled: bool
    times_sorted: int | None = Field(description="How often the user chose this for the payee")


@action(name="list_rules", effect="read", summary="The person's rules and remembered payees")
class ListRules:
    class Input(ActionInput):
        pass

    Output = Result[RulesFacts, RuleRow]

    @staticmethod
    def run(conn: sqlite3.Connection, inp: Input) -> Output:
        rules, learned, policies = list_user_rules(conn), list_learned_rules(conn), list_policies(conn)
        names = payee_labels(conn, [r.counterparty_key for r in learned])
        rows = [
            RuleRow(kind="your_rule", id=r["id"], matches=r["pattern"], category=r["category"],
                    subcategory=r["subcategory"], direction=None, enabled=r["enabled"], times_sorted=None)
            for r in rules
        ] + [
            RuleRow(kind="remembered_payee", id=None,
                    matches=names.get(r.counterparty_key, r.counterparty_key)
                    + (f" (only transactions that look like {r.only_for})" if r.only_for else ""),
                    category=r.category, subcategory=r.subcategory,
                    direction="out" if r.direction == "debit" else "in", enabled=True, times_sorted=r.support,
                    payee_key=r.counterparty_key)
            for r in learned
        ] + [
            RuleRow(kind="small_payments", id=p["id"], matches=f"Payments to people up to {p['max_amount']:g}",
                    category=p["category"], subcategory=p["subcategory"], direction="out",
                    enabled=bool(p["enabled"]), times_sorted=None, max_amount=p["max_amount"])
            for p in policies
        ]
        return ListRules.Output(
            facts=RulesFacts(your_rules=len(rules), remembered_payees=len(learned),
                             small_payment_rules=len(policies)), **capped(rows), link="#/settings/rules"
        )


class QueueFacts(MoneyFacts):
    waiting: int = Field(description="Transactions waiting for an answer: unsorted and guessed")
    unsorted: int
    guessed: int
    skipped: int = Field(description="Transactions the user set aside, not among the waiting")
    questions: int = Field(description="The waiting transactions grouped by payee")


class Suggestion(BaseModel):
    category: str
    subcategory: str | None
    reason: str
    pair_with: str | None = Field(None, description="The transaction this would be paired with, as one move between accounts")


class QueueRow(BaseModel):
    payee: str
    direction: Literal["in", "out"]
    count: int
    total: float
    first_date: str
    last_date: str
    payment_ids: list[str] = Field(description="At most 20 of them, oldest first")
    suggestions: list[Suggestion] = Field(description="For the oldest transaction, best first")


@action(name="get_sort_queue", effect="read", summary="Transactions waiting to be checked, by payee, with suggestions")
class GetSortQueue:
    class Input(ActionInput):
        limit: Limit = DEFAULT_ROWS

    Output = Result[QueueFacts, QueueRow]

    @staticmethod
    def run(conn: sqlite3.Connection, inp: Input) -> Output:
        bar = get_confidence_threshold(conn)
        counts = queue_counts(conn, bar)
        queue = group_review_queue(list_review_queue(conn, bar), payee_groups(conn).keys)
        questions = [list(items) for _, items in groupby(queue, key=lambda i: i["group_key"])]
        shown = questions[:inp.limit]
        # Suggestions can cost a similarity search each, so only for what is returned.
        heads = with_payee(conn, [items[0] for items in shown])
        attach_suggestions(conn, heads)
        rows = [
            QueueRow(
                payee=head["payee_all"] or head["payee"], direction=direction_of(head), count=len(items),
                total=round(sum(i["amount"] for i in items), 2),
                first_date=items[0]["txn_date"], last_date=items[-1]["txn_date"],
                payment_ids=[i["transaction_id"] for i in items[:DEFAULT_ROWS]],
                suggestions=[Suggestion(**{k: s.get(k) for k in Suggestion.model_fields}) for s in head["suggestions"]],
            )
            for head, items in zip(heads, shown, strict=True)
        ]
        return GetSortQueue.Output(
            facts=QueueFacts(
                waiting=counts["unsorted"] + counts["guesses"], unsorted=counts["unsorted"],
                guessed=counts["guesses"], skipped=counts["set_aside"], questions=len(questions),
            ),
            rows=rows, more=len(questions) - len(rows), link="#/check",
        )


# What can keep a month from closing. A guess to check never does.
Step = Literal["statements", "uncategorised", "month_over"]


# Beside the count, because "ready" and "21 to confirm" read as a contradiction without it.
_GUESSES_NOTE = ("Checking these is optional. The month can be closed without it: they then keep the "
                 "category they were given, and are not asked about unless it is reopened. "
                 "Asked to help with what is left, help with these.")


class MonthFacts(MoneyFacts):
    month: str
    state: Literal["open", "ready", "closed"] = Field(description="ready: nothing stops it from being closed; guesses never do")
    closed_at: UtcTime | None
    steps_left: list[Step]
    unsorted: int = Field(description="Transactions with no category yet")
    unsorted_total: float
    to_confirm: int = Field(description="Transactions with a guess waiting to be checked")
    guesses_note: str | None = Field(description="What the guesses mean for closing, while any wait")
    days_left: int = Field(description="Days until the month is over")


class MonthAccountRow(BaseModel):
    id: str | None
    name: str
    statements: Literal["in", "partial", "missing"] = Field(description="in: they cover the whole month")
    covered_from: str | None
    covered_through: str | None
    balanced: bool | None


@action(
    name="get_month_status", effect="read",
    summary="Whether a month is open, ready to close or closed, what is left, and its statements",
)
class GetMonthStatus:
    class Input(ActionInput):
        month: Month = Field(description="As YYYY-MM")

    Output = Result[MonthFacts, MonthAccountRow]

    @staticmethod
    def run(conn: sqlite3.Connection, inp: Input) -> Output:
        found = month_state(conn, inp.month)
        steps = found["checklist"]
        guesses = steps["to_confirm"]["count"]
        rows = [
            MonthAccountRow(id=a["account_id"], name=a["name"], statements=a["state"], covered_from=a["from"],
                            covered_through=a["through"], balanced=a["balanced"])
            for a in steps["statements"]["accounts"]
        ]
        return GetMonthStatus.Output(
            facts=MonthFacts(
                month=inp.month, state=found["state"], closed_at=found["closed_at"], steps_left=open_steps(steps),
                unsorted=steps["uncategorised"]["count"], unsorted_total=steps["uncategorised"]["amount"],
                to_confirm=guesses, guesses_note=_GUESSES_NOTE if guesses and found["state"] != "closed" else None,
                days_left=steps["month_over"]["days_left"],
            ),
            **capped(rows), link=f"#/month/{inp.month}",
        )
