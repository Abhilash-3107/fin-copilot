"""Moving, starting over and deleting a statement.

Deleting is not recorded row by row: the statement bin holds the rows, and undo is the
bin's put-back (db/queries/statement_bin.py).
"""
from __future__ import annotations

import json
import logging
import sqlite3

from pydantic import BaseModel, Field

from finance_copilot.actions.errors import ActionError
from finance_copilot.actions.registry import ActionInput, action, in_summary
from finance_copilot.actions.write_common import count, later
from finance_copilot.config import settings
from finance_copilot.db.queries.accounts import (
    NAME_MAX_LENGTH,
    account_labels,
    create_account,
    delete_empty_accounts,
    label_for_statement,
)
from finance_copilot.db.queries.embeddings import delete_embeddings
from finance_copilot.db.queries.months import refuse_closed, refuse_closed_payments
from finance_copilot.db.queries.statement_bin import BinError, list_bin, move_to_bin, put_back
from finance_copilot.db.queries.transactions import delete_payments, merge_duplicate_payments
from finance_copilot.db.queries.transfers import release_transfers, unpair_same_account
from finance_copilot.db.restore_points import create_restore_point
from finance_copilot.demo_seed import DEMO_STATEMENTS, has_demo_data
from finance_copilot.pipeline.dedup import payments_account_already_has
from finance_copilot.pipeline.ingest import statement_span
from finance_copilot.pipeline.pairing import pair_transfers_locked

logger = logging.getLogger(__name__)


def _statement(conn: sqlite3.Connection, statement_id: str) -> sqlite3.Row:
    found = conn.execute("SELECT * FROM statements WHERE id = ?", (statement_id,)).fetchone()
    if not found:
        raise ActionError("not_found", "Statement not found")
    return found


def _ids(conn: sqlite3.Connection, statement_id: str) -> list[str]:
    return [r[0] for r in conn.execute("SELECT id FROM transactions WHERE statement_id = ?", (statement_id,))]


def _refuse_while_sorting(conn: sqlite3.Connection, statement_id: str, action: str) -> None:
    """Refuse while a sort that could be writing this statement's payments is running: its
    own, or one over the whole ledger. A sort still waiting for its turn is not a reason
    to refuse; it is dropped with the statement. Call it under the write lock."""
    from finance_copilot.api.routes.annotations import _reap_stale_jobs

    _reap_stale_jobs(conn)
    sorting = conn.execute(
        "SELECT 1 FROM annotation_jobs WHERE status = 'running' AND kind = 'annotate' "
        "AND (statement_id = ? OR statement_id IS NULL) LIMIT 1",
        (statement_id,),
    ).fetchone()
    if sorting:
        raise ActionError(
            "conflict", f"This statement is being categorised right now. {action} once categorising finishes.")


def _named(conn: sqlite3.Connection, statement: sqlite3.Row) -> tuple[str, str]:
    """(account label, days covered): how the statement list names a statement."""
    return label_for_statement(account_labels(conn), statement), statement_span(statement)


def _embed_again(conn: sqlite3.Connection, transaction_ids: list[str]) -> None:
    """Rows an undo brought back have no vectors: the delete or reset dropped them."""
    from finance_copilot.pipeline.embed import embed_transactions

    labelled = [r[0] for r in conn.execute(
        "SELECT transaction_id FROM annotations WHERE transaction_id IN (SELECT value FROM json_each(?))",
        (json.dumps(transaction_ids),))]
    if labelled:
        later(conn, lambda own: embed_transactions(own, labelled))


def refuse_in_demo(change) -> None:
    """The demo's guard is on the app's routes; an assistant's approval does not pass them."""
    if settings.demo_mode and change.actor != "ui":
        raise ActionError("conflict", "The demo does not allow this.")


# --- move --------------------------------------------------------------------------------


def _payments_left_in_old_account(conn: sqlite3.Connection, statement: sqlite3.Row) -> int:
    """How many payments the statement skipped at ingest (they were in its account
    already) are still in that account, in its dates. A statement that skipped
    payments whose owner was deleted since claims none of them: deleting a
    statement does not restore what a later file skipped."""
    skipped = (statement["rows_in_file"] or 0) - (statement["rows_added"] or 0)
    start = statement["printed_start"] or statement["period_start"]
    end = statement["printed_end"] or statement["period_end"]
    if skipped <= 0 or not start or not end:
        return 0
    still_there = conn.execute(
        "SELECT COUNT(*) FROM transactions t JOIN statements s ON s.id = t.statement_id "
        "WHERE s.account_id = ? AND s.id != ? AND t.txn_date BETWEEN ? AND ?",
        (statement["account_id"], statement["id"], start, end),
    ).fetchone()[0]
    return min(skipped, still_there)


def _all_statements(conn: sqlite3.Connection) -> list[list]:
    """[statement id, account id, how many transactions] for every statement in the ledger."""
    return [list(r) for r in conn.execute(
        "SELECT s.id, s.account_id, COUNT(t.id) FROM statements s "
        "LEFT JOIN transactions t ON t.statement_id = s.id GROUP BY s.id ORDER BY s.id")]


def _refuse_into_closed_months(conn: sqlite3.Connection, record) -> None:
    """A month closed since the move freezes what undoing it would touch: the statement's
    transactions, the duplicates it removed, and the pairs it made or took apart."""
    from finance_copilot.changes import store

    ids = _ids(conn, record.input["statement_id"])
    months = set()
    for entry in store.entries_of(conn, record.id):
        if entry.table == "transaction_links":
            ids += entry.transaction_ids()
        elif entry.table == "transactions" and entry.after is None:
            months.add(entry.before["txn_date"][:7])
    refuse_closed(conn, months, action="undo this move")
    refuse_closed_payments(conn, ids, action="undo this move", with_partners=True)


@action(name="move_statement", effect="write", summary="Move a statement to another account",
        tier="change", destructive=True, idempotent=False)
class MoveStatement:
    """An account left with no statements goes away."""

    class Input(ActionInput):
        statement_id: str = Field(description="A statement's id, from list_accounts")
        account_id: str | None = Field(None, description="The account to move it to, from list_accounts")
        new_account: bool = Field(False, description="true starts a new account for it instead")
        name: str | None = Field(None, description="What to call the new account")

    class Output(BaseModel):
        id: str
        account_id: str
        account_label: str
        rows_already_there: int
        work_carried_over: int
        work_not_carried: int
        payments_left_behind: int
        left_behind_account_label: str | None
        statement_deleted: bool

    # Half a move undone would leave the same transactions in two accounts.
    whole = True

    @staticmethod
    def apply(conn, inp, change) -> MoveStatement.Output:
        if bool(inp.account_id) == inp.new_account:
            raise ActionError("invalid_input", "Say which account to move it to, or ask for a new one.")
        name = (inp.name or "").strip()
        if inp.new_account and not name:
            raise ActionError("invalid_input", "Give the new account a name, so you can tell the two accounts apart.")
        if len(name) > NAME_MAX_LENGTH:
            raise ActionError("invalid_input", f"An account name can be at most {NAME_MAX_LENGTH} characters.")
        statement_id = inp.statement_id
        statement = _statement(conn, statement_id)
        old_account = statement["account_id"]
        if inp.new_account or old_account != inp.account_id:
            # Which account a payment is in decides which payments are transfers between
            # accounts, so a move reaches the pairs of a closed month: refused, like delete.
            refuse_closed_payments(conn, _ids(conn, statement_id), action="move this statement", with_partners=True)
        if inp.new_account:
            siblings = conn.execute(
                "SELECT COUNT(*) FROM statements WHERE account_id = ?", (old_account,)).fetchone()[0]
            if siblings <= 1:
                raise ActionError(
                    "invalid_input",
                    "This is the only statement in its account, so it already has an account of its own.",
                )
            _refuse_while_sorting(conn, statement_id, "Move it")
            target = create_account(conn, statement["bank_name"], statement["account_ref"], name)
        else:
            target = inp.account_id
            if not conn.execute("SELECT 1 FROM accounts WHERE id = ?", (target,)).fetchone():
                raise ActionError("not_found", "Account not found")
            if old_account != target:
                _refuse_while_sorting(conn, statement_id, "Move it")
        already_there = carried_over = not_carried = left_behind = 0
        deleted = False
        if old_account != target:
            account_label, span = _named(conn, statement)
            left_behind = _payments_left_in_old_account(conn, statement)
            # The target may hold some of these payments already (the file first
            # landed in the wrong account): the account's own copies stay, the
            # duplicates go (after their work moves over), and a statement left
            # with no payments goes too.
            duplicates = payments_account_already_has(conn, statement_id, target)
            already_there = len(duplicates)
            if duplicates:
                if not change.proposing:
                    # The copies are deleted for good once the change is forgotten.
                    create_restore_point(
                        conn, reason="move_statement", label=f"Before moving {account_label} - {span}",
                        change_id=change.record_id)
                # What the user did to the duplicates goes onto the account's own
                # copies first; the same step then deletes them.
                carried_over, not_carried = merge_duplicate_payments(conn, duplicates)
                delete_payments(conn, [dup for dup, _ in duplicates])
                conn.execute(
                    "UPDATE statements SET rows_added = MAX(COALESCE(rows_added, 0) - ?, 0) WHERE id = ?",
                    (already_there, statement_id),
                )
            deleted = bool(duplicates) and not _ids(conn, statement_id)
            if deleted:
                conn.execute("DELETE FROM statements WHERE id = ?", (statement_id,))
                conn.execute(
                    "DELETE FROM annotation_jobs WHERE statement_id = ? AND status = 'queued' AND kind = 'annotate'",
                    (statement_id,),
                )
            else:
                conn.execute("UPDATE statements SET account_id = ? WHERE id = ?", (target, statement_id))
            delete_empty_accounts(conn)
            # Which payments are transfers between accounts depends on which
            # accounts they sit in: a pair now inside one account is no transfer,
            # and payments now in different accounts may be one.
            unpair_same_account(conn)
            pair_transfers_locked(conn)
        # Undo compares with the statements as this move leaves them.
        change.remember = {"statements": _all_statements(conn)}
        labels = account_labels(conn)
        if old_account != target:
            change.summary = f"Moved {in_summary(account_label)} ({span}) to {in_summary(labels[target])}"
        return MoveStatement.Output(
            id=statement_id,
            account_id=target,
            account_label=labels[target],
            rows_already_there=already_there,
            # How many of those had work of the user's (a label, note, name, group,
            # skip or link) that now sits on the payment the account already had.
            work_carried_over=carried_over,
            # How many had a label, note, name or group role of the user's, or a transfer
            # pair, that differed from the account's own copy or could not move: the
            # account's own was kept instead.
            work_not_carried=not_carried,
            # Payments in the moved statement's dates that the statement skipped at
            # ingest (they were in its old account then) and that stay there.
            payments_left_behind=0 if deleted else left_behind,
            left_behind_account_label=labels.get(old_account),
            statement_deleted=deleted,
        )

    @staticmethod
    def check_undo(conn, record) -> None:
        _refuse_while_sorting(conn, record.input["statement_id"], "Undo this")
        _refuse_into_closed_months(conn, record)
        # The check that kept transactions from doubling was made for these statements,
        # in these accounts. With any other set, the move is undone by moving again.
        if not record.remember or record.remember.get("statements") != _all_statements(conn):
            raise ActionError(
                "conflict",
                "Statements have been added, moved or deleted since this move, so it can't be undone. "
                "Move the statement instead.",
            )

    @staticmethod
    def after_undo(conn, undone) -> None:
        _embed_again(conn, undone.transactions)


# --- start over --------------------------------------------------------------------------


@action(name="clear_statement_labels", effect="write", summary="Start over with a statement's categories",
        tier="change", destructive=True, idempotent=True)
class ClearStatementLabels:
    """Remove every category and tag on a statement's transactions, keeping the statement
    and its transactions."""

    class Input(ActionInput):
        statement_id: str = Field(description="A statement's id, from list_accounts")

    class Output(BaseModel):
        reset: str
        annotations_deleted: int

    @staticmethod
    def apply(conn, inp, change) -> ClearStatementLabels.Output:
        refuse_in_demo(change)
        statement = _statement(conn, inp.statement_id)
        _refuse_while_sorting(conn, inp.statement_id, "Start over")
        txn_ids = _ids(conn, inp.statement_id)
        refuse_closed_payments(conn, txn_ids, action="start this statement over", with_partners=True)
        deleted = 0
        if txn_ids:
            ids = json.dumps(txn_ids)  # one variable however many there are
            # A pair with a payment in another statement is taken apart on both
            # sides (the other statement's payment goes back to To sort), and
            # pairing runs again once the labels are cleared: what two statements
            # agree on is a fact, so a signed, unambiguous pair comes back, and
            # one the user took apart stays apart.
            deleted = conn.execute(
                "SELECT COUNT(*) FROM annotations WHERE transaction_id IN (SELECT value FROM json_each(?))", (ids,)
            ).fetchone()[0]
            release_transfers(conn, txn_ids, drop_decisions=False)
            conn.execute("DELETE FROM annotations WHERE transaction_id IN (SELECT value FROM json_each(?))", (ids,))
            delete_embeddings(conn, txn_ids)
            pair_transfers_locked(conn)
        account_label, span = _named(conn, statement)
        change.summary = f"Started over with {in_summary(account_label)} ({span})"
        return ClearStatementLabels.Output(reset=inp.statement_id, annotations_deleted=deleted)

    @staticmethod
    def check_undo(conn, record) -> None:
        _refuse_while_sorting(conn, record.input["statement_id"], "Undo this")

    @staticmethod
    def after_undo(conn, undone) -> None:
        _embed_again(conn, undone.transactions)


# --- delete and put back -----------------------------------------------------------------


def put_back_statement(conn: sqlite3.Connection, statement_id: str) -> dict:
    """The bin's put-back with every check it needs. The caller holds the write lock and
    rolls back on an error."""
    if conn.execute(
        "SELECT 1 FROM annotation_jobs WHERE status = 'running' AND kind IN ('annotate', 'reembed') LIMIT 1"
    ).fetchone():
        raise ActionError("conflict", "Finance Copilot is busy categorising. Try again when it finishes.")
    from finance_copilot.changes.view import named

    result = put_back(conn, statement_id)
    result["left"] = [{**item, "why": "not paired again"} for item in named(conn, result.pop("not_paired"))]
    # As for an upload: sample payments never sit next to real ones.
    if has_demo_data(conn) and conn.execute(
        f"SELECT EXISTS (SELECT 1 FROM statements WHERE id NOT IN ({DEMO_STATEMENTS}))"
    ).fetchone()[0]:
        raise BinError(
            "sample_data",
            "Sample data would sit next to your own statements. "
            "Remove the sample data first (Settings > Your data), then put this statement back.",
        )
    return result


def queue_the_waiting_sort(conn: sqlite3.Connection, statement_id: str, result: dict) -> None:
    """A sort that was waiting when the statement was deleted waits again."""
    from finance_copilot.api.routes.annotations import enqueue_annotation_job

    if result.pop("was_waiting_to_sort"):
        # As for an upload: the statement is back, and "Sort again" works if this does not.
        try:
            enqueue_annotation_job(conn, statement_id, queue=True)
        except Exception:
            logger.exception("could not queue sorting for statement %s", statement_id)


def _what_deleting_takes(conn: sqlite3.Connection, statement_id: str, payments: int) -> str:
    """What the person agrees to lose, and what putting it back does and does not do
    (db/queries/statement_bin.py). Asked before the delete."""
    from finance_copilot.api.routes.statements import _shared_with_others

    shared = _shared_with_others(conn).get(statement_id, 0)
    also = f" {count(shared, 'transaction')} another statement also covered go too." if shared else ""
    return (
        f"Deletes this statement's {count(payments, 'transaction')} with their categories, notes, names and "
        f"groups, and takes apart any transfer with another statement.{also} "
        "You can put it back from Settings > Changes for 30 days, unless the same file has been added again "
        "or one of its months is closed. What you change in the meantime stays as you left it. "
        "A restore point is saved first.")


@action(name="delete_statement", effect="write", summary="Delete a statement with everything on it",
        tier="heavy", destructive=True, idempotent=True)
class DeleteStatement:
    """It goes to the bin, where it can be put back for 30 days, and a restore point of the
    whole ledger is saved first."""

    recorded = False
    saves_point = True

    class Input(ActionInput):
        statement_id: str = Field(description="A statement's id, from list_accounts")

    class Output(BaseModel):
        deleted: str
        restore_point: dict | None

    @staticmethod
    def apply(conn, inp, change) -> DeleteStatement.Output:
        refuse_in_demo(change)
        statement = _statement(conn, inp.statement_id)
        _refuse_while_sorting(conn, inp.statement_id, "Delete it")
        txn_ids = _ids(conn, inp.statement_id)
        refuse_closed_payments(conn, txn_ids, action="delete this statement", with_partners=True)
        account_label, span = _named(conn, statement)
        point = None
        if not change.proposing:
            point = create_restore_point(
                conn, reason="delete_statement", label=f"Before deleting {account_label} - {span}",
                change_id=change.record_id)
        change.consequence = _what_deleting_takes(conn, inp.statement_id, len(txn_ids))
        move_to_bin(conn, inp.statement_id, account_label=account_label, span=span)
        change.summary = f"Deleted {in_summary(account_label)} ({span}), {count(len(txn_ids), 'transaction')}"
        change.transactions = len(txn_ids)
        return DeleteStatement.Output(deleted=inp.statement_id, restore_point=point)

    @staticmethod
    def undo(conn, record):
        from finance_copilot.changes import Undone

        statement_id = record.input["statement_id"]
        result = put_back_statement(conn, statement_id)
        left = result.pop("left")
        ids = _ids(conn, statement_id)
        return Undone(
            record.id, restored=result["payments"], transactions=ids, since=record.at, left=left,
            extra={**result, "statement_id": statement_id},
        )

    @staticmethod
    def undo_until(conn, record) -> str | None:
        statement_id = record.input["statement_id"]
        return next((b["kept_until"] for b in list_bin(conn) if b["statement_id"] == statement_id), None)

    @staticmethod
    def after_undo(conn, undone) -> None:
        queue_the_waiting_sort(conn, undone.extra["statement_id"], dict(undone.extra))
