"""Ask the person, in the app's chat, what payments were for.

It writes nothing. The chat puts the questions under its answer, the person's picks are
saved by the routes Check uses, and the model never sees them (chat/questions.py). A front
door with no screen for the questions does not have it.
"""
from __future__ import annotations

import sqlite3
from typing import Literal

from pydantic import BaseModel, Field

from finance_copilot.actions.errors import ActionError
from finance_copilot.actions.registry import ActionInput, action
from finance_copilot.db.queries.annotations import review_items, waiting_ids
from finance_copilot.db.queries.app_settings import get_confidence_threshold
from finance_copilot.db.queries.payee import payee_groups
from finance_copilot.pipeline.review_queue import group_review_queue

_ASKED = ("The app is asking the person now and saves their answers without you. "
          "Look these up again before you speak of them.")


@action(name="ask_about_transactions", effect="read", summary=(
    "Ask the person what transactions with no guess, or Unknown, were for; the app offers categories. "
    "To help sort, confirm real guesses and ask the rest, in one reply."))
class AskAboutTransactions:
    chat_only = True

    class Input(ActionInput):
        transaction_ids: list[str] = Field(min_length=1, max_length=100)

    class Output(BaseModel):
        status: Literal["asked"] = "asked"
        transactions: int
        payees: int
        message: str
        # For the chat's questions block, which takes them out: the model is not told.
        transaction_ids: list[str]

    @staticmethod
    def run(conn: sqlite3.Connection, inp: AskAboutTransactions.Input) -> AskAboutTransactions.Output:
        # One set aside counts when it is named: the person asked about it.
        wanted = waiting_ids(conn, get_confidence_threshold(conn), inp.transaction_ids)
        waiting = group_review_queue(review_items(conn, list(wanted)), payee_groups(conn).keys)
        if not waiting:
            raise ActionError(
                "invalid_input",
                "None of these waits to be checked (they are categorised or in a closed month), so there is nothing "
                "to ask. search_payments with state unsorted or guessed lists what waits.")
        # In the queue's order, which the screen keeps as answers come in.
        return AskAboutTransactions.Output(
            transactions=len(waiting), payees=len({i["group_key"] for i in waiting}), message=_ASKED,
            transaction_ids=[i["transaction_id"] for i in waiting])
