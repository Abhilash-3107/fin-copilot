"""Account routes: list the accounts statements belong to, and name them."""
from __future__ import annotations

import sqlite3

from fastapi import APIRouter, Depends
from pydantic import BaseModel

from finance_copilot.actions.write_common import still_there
from finance_copilot.api.deps import get_db
from finance_copilot.changes.engine import apply_now
from finance_copilot.db.queries.accounts import get_account, list_accounts
from finance_copilot.db.queries.books import books

router = APIRouter()


@router.get("")
def get_accounts(conn: sqlite3.Connection = Depends(get_db)):
    """Every account that holds a statement, with its label, how many statements it
    has, the dates its payments span and its latest known balance."""
    return list_accounts(conn)


@router.get("/books")
def get_books(conn: sqlite3.Connection = Depends(get_db)):
    """The books: every account by every month that holds a statement (the last twelve,
    and any month between them that has none), with each cell's payments, statements,
    coverage and balance check, and the moves between the user's own accounts."""
    return books(conn)


class AccountPatch(BaseModel):
    name: str


@router.patch("/{account_id}")
def patch_account(
    account_id: str,
    body: AccountPatch,
    conn: sqlite3.Connection = Depends(get_db),
):
    """Name an account. A blank name clears it, back to the bank and last digits."""
    _, change_id = apply_now(conn, "rename_account", {"account_id": account_id, "name": body.name})
    return {**still_there(get_account(conn, account_id), "Account"), "change_id": change_id}
