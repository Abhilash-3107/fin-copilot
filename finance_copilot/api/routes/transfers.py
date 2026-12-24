"""Transfer routes: pair two payments by hand (Teach Me), and take a pair apart.

Pairing by itself is the pipeline's job (pipeline/pairing.py, after a statement
lands). These routes are the user's decisions: choosing a candidate Teach Me
offered, and Unpair. Both return an undo token for POST /annotations/review-queue/undo,
which restores the link, the two annotations and the recorded unpairings exactly.
"""
from __future__ import annotations

import sqlite3

from fastapi import APIRouter, Depends
from pydantic import BaseModel

from finance_copilot.api.deps import get_db
from finance_copilot.changes import apply_now
from finance_copilot.db.queries.transfers import with_transfer

router = APIRouter()


class PairBody(BaseModel):
    transaction_id: str
    with_transaction_id: str


class UnpairBody(BaseModel):
    transaction_id: str


@router.post("/pair")
def pair(body: PairBody, conn: sqlite3.Connection = Depends(get_db)):
    """Pair two payments as a transfer between the user's own accounts: one a debit,
    one a credit, the same amount, within three days, in different accounts, and
    neither already paired nor labelled by the user as something other than Self
    Transfers. 409 when they no longer fit (a payment was sorted or paired since
    the card was shown)."""
    out, change_id = apply_now(conn, "pair_movements", body.model_dump())
    transfer = with_transfer(conn, [{"id": body.transaction_id}])[0]["transfer"]
    return {
        "transaction_ids": out.transaction_ids, "transfer": transfer,
        "undo_token": change_id, "change_id": change_id,
    }


@router.post("/unpair")
def unpair_payment(body: UnpairBody, conn: sqlite3.Connection = Depends(get_db)):
    """Take this payment's pair apart. Both payments go back to To sort (one the user
    labelled themselves keeps its label), and the pair is remembered so it is not made
    again. `unpaired` is the two payments, `to_sort` the ones that went back to To sort,
    and `account_labels` says which account each of the two is in (for the toast)."""
    out, change_id = apply_now(conn, "unpair_movements", body.model_dump())
    return {**out.model_dump(), "undo_token": change_id, "change_id": change_id}
