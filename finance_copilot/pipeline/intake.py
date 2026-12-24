"""Taking a statement file in: what an upload and the assistant's add_statement share
once the file's bytes are in hand."""
from __future__ import annotations

import logging
import os
import sqlite3
import tempfile
from pathlib import Path

from finance_copilot.config import settings
from finance_copilot.db.queries.accounts import account_labels, label_for_statement, ref_last4
from finance_copilot.db.queries.transactions import statement_balance_checks
from finance_copilot.pipeline.ingest import check_continuity, check_description_formats, ingest_pdf

logger = logging.getLogger(__name__)

# Bank statements are a few MB at most; refuse anything larger so a bad or hostile
# file can't exhaust memory (it is buffered to read it).
MAX_UPLOAD_BYTES = 25 * 1024 * 1024


def public(statement: dict) -> dict:
    """A statement row as the API shows it: the account number only as its last
    four digits. The full number is the key to the account; it stays in the ledger."""
    shown = {k: v for k, v in statement.items() if k != "account_ref"}
    shown["account_ref_last4"] = ref_last4(statement.get("account_ref"))
    return shown


def ingest_pdf_bytes(contents: bytes, password: str | None, conn: sqlite3.Connection):
    # Stage the statement next to the DB with owner-only perms, not in the shared
    # /tmp: this is the app's most sensitive data, and a crash between write and
    # unlink must not leave a bank statement world-readable in a shared temp dir.
    data_dir = Path(settings.db_path).parent
    data_dir.mkdir(parents=True, exist_ok=True)
    # mkstemp creates the file 0600 by default; write via its fd so the bytes
    # never touch a wider-permissioned path.
    fd, tmp_path = tempfile.mkstemp(suffix=".pdf", dir=data_dir)
    try:
        with os.fdopen(fd, "wb") as tmp:
            tmp.write(contents)
    except BaseException:
        os.unlink(tmp_path)
        raise
    try:
        return ingest_pdf(tmp_path, password=password, conn=conn)
    finally:
        os.unlink(tmp_path)


def landed(conn: sqlite3.Connection, statement) -> dict:
    """What is told about a statement that landed, and its sort queued."""
    from finance_copilot.api.routes.annotations import enqueue_annotation_job

    warnings = (
        check_continuity(conn, statement)
        + statement.notices
        + check_description_formats(conn, statement)
    )

    # Sorting starts by itself. Failing to queue it must not fail an upload that
    # already landed: the statement is there and "Sort again" still works.
    try:
        job = enqueue_annotation_job(conn, statement.id, queue=True)
        sorting_job_id = job["job_id"]
    except Exception:
        logger.exception("could not queue sorting for statement %s", statement.id)
        sorting_job_id = None
    # What the page reports for each file: payments added, and whether the
    # running balance reconciles.
    transaction_count = conn.execute(
        "SELECT COUNT(*) FROM transactions WHERE statement_id = ?", (statement.id,)
    ).fetchone()[0]
    balance_check = statement_balance_checks(conn, statement_id=statement.id).get(
        statement.id, {"checked": 0, "consistent": 0, "balanced": True}
    )
    return {
        **public(statement.model_dump()),
        "warnings": warnings,
        "transaction_count": transaction_count,
        # What the file held, what of it was new, and what the account had already.
        "rows_in_file": statement.rows_in_file,
        "rows_added": statement.rows_added,
        "rows_already_in": statement.rows_in_file - statement.rows_added,
        "balance_check": balance_check,
        "sorting_job_id": sorting_job_id,
        "account_label": label_for_statement(account_labels(conn), statement.model_dump()),
        "account_is_new": statement.account_is_new,
        "transfers_paired": statement.transfers_paired,
    }
