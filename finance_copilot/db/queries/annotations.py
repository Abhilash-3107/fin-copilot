"""Read/write helpers for annotations, including the low-confidence review queue."""
from __future__ import annotations

import sqlite3

from finance_copilot.db.queries.categories import resolve_category_ids
from finance_copilot.db.queries.common import UNCATEGORIZED, dump_string_list, unsorted_sql
from finance_copilot.db.queries.months import OUTSIDE_CLOSED_MONTHS_SQL
from finance_copilot.db.queries.transfers import unpair_if_relabelled
from finance_copilot.models.annotation import Annotation
from finance_copilot.pipeline.sources import REVIEWABLE_SOURCES, VERIFIED_SOURCES


def _resolve_label(conn: sqlite3.Connection, category: str, subcategory: str | None) -> tuple:
    """(category_id, subcategory, subcategory_id) for a machine-written label."""
    from finance_copilot.db.queries.taxonomy import canonical_subcategory

    category_id, subcategory_id = resolve_category_ids(conn, category, subcategory)
    if subcategory and subcategory_id is None:
        subcategory, subcategory_id = canonical_subcategory(conn, category_id, subcategory)
    return category_id, subcategory, subcategory_id


def insert_annotation(conn: sqlite3.Connection, annotation: Annotation) -> bool:
    """Insert an annotation row, resolving category/subcategory ids.

    Inserts only when the transaction has no annotation yet: on a conflicting
    transaction_id it does nothing rather than overwriting, so a re-run or an
    errant POST can never clobber an existing row's original_source /
    annotated_at / reasoning history. Edits must go through update_annotation.
    Returns True when a row was inserted, False when one already existed. A new
    annotation also clears the payment's snooze: a skipped payment that now has
    an answer (a hand label, or a machine guess from a later run) is a new
    question, not the one that was set aside.

    A subcategory name outside the taxonomy (an LLM's free text, a learned
    rule's stale name) is snapped to the sibling it plainly means or dropped,
    so writes never create orphaned subcategories. Callers that need
    strictness (a user's choice) validate before inserting.
    """
    category_id, subcategory, subcategory_id = _resolve_label(conn, annotation.category, annotation.subcategory)
    cur = conn.execute(
        """
        INSERT INTO annotations
            (id, transaction_id, merchant, category, subcategory, tags, confidence, source,
             category_id, subcategory_id, reasoning)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(transaction_id) DO NOTHING
        """,
        (
            annotation.id,
            annotation.transaction_id,
            annotation.merchant,
            annotation.category,
            subcategory,
            annotation.tags,
            annotation.confidence,
            annotation.source,
            category_id,
            subcategory_id,
            annotation.reasoning,
        ),
    )
    if cur.rowcount > 0:
        conn.execute(
            "UPDATE transactions SET review_snoozed_at = NULL WHERE id = ?", (annotation.transaction_id,)
        )
    return cur.rowcount > 0


# Columns a patch is allowed to set. The column names are interpolated into the
# UPDATE (SQLite can't parameterize identifiers), so they must never come from
# request-shaped data - validate against this allowlist to keep the injection
# surface closed regardless of caller.
def replace_machine_annotation(
    conn: sqlite3.Connection,
    annotation_id: str,
    *,
    merchant: str | None,
    category: str,
    subcategory: str | None,
    tags: str | None,
    confidence: float,
    source: str,
    reasoning: str | None,
) -> bool:
    """Overwrite a machine-produced annotation, or a built-in rule's, with a re-evaluated one.

    The WHERE clause refuses any other row, so a human label can never be
    replaced even if a caller gets the candidate set wrong. The payment's snooze
    survives when the category is unchanged (the user already skipped this exact
    question) and clears when the answer changed. Caller commits.
    """
    from finance_copilot.pipeline.sources import GUESS_SOURCES

    category_id, subcategory, subcategory_id = _resolve_label(conn, category, subcategory)
    placeholders = ",".join("?" * len(GUESS_SOURCES))
    previous = conn.execute(
        f"SELECT transaction_id, category FROM annotations WHERE id = ? AND source IN ({placeholders})",
        (annotation_id, *sorted(GUESS_SOURCES)),
    ).fetchone()
    if previous is None:
        return False
    conn.execute(
        """
        UPDATE annotations
        SET merchant = ?, category = ?, subcategory = ?, tags = ?, confidence = ?,
            source = ?, reasoning = ?, category_id = ?, subcategory_id = ?,
            annotated_at = datetime('now')
        WHERE id = ?
        """,
        (merchant, category, subcategory, tags, confidence, source, reasoning,
         category_id, subcategory_id, annotation_id),
    )
    if previous["category"] != category:
        conn.execute(
            "UPDATE transactions SET review_snoozed_at = NULL WHERE id = ?", (previous["transaction_id"],)
        )
    return True


def demote_machine_annotation(conn: sqlite3.Connection, annotation_id: str, cap: float) -> bool:
    """Cap a machine annotation's confidence so it re-enters the review queue.
    Never touches human rows. Caller commits."""
    from finance_copilot.pipeline.sources import MACHINE_SOURCES

    placeholders = ",".join("?" * len(MACHINE_SOURCES))
    cur = conn.execute(
        f"UPDATE annotations SET confidence = MIN(confidence, ?) "
        f"WHERE id = ? AND confidence > ? AND source IN ({placeholders})",
        (cap, annotation_id, cap, *sorted(MACHINE_SOURCES)),
    )
    return cur.rowcount == 1


_UPDATABLE_COLUMNS = frozenset(
    {"merchant", "category", "subcategory", "tags", "confidence", "category_id", "subcategory_id"}
)


def update_annotation(
    conn: sqlite3.Connection, annotation_id: str, patch: dict, *, decision: bool = True
) -> None:
    """Update an existing annotation, including explicit None values (clears the field).

    Sets source='manual', preserving the pipeline source in original_source on
    the first manual touch, and refreshes annotated_at. With decision=False (an
    edit of words only, merchant and tags, that is not a decision about the label)
    the source stays as it was; that is what a closed month accepts, because the
    lock covers source. Every writer that answers for the user keeps the default.
    """
    unknown = set(patch) - _UPDATABLE_COLUMNS
    if not decision and set(patch) - {"merchant", "tags"}:
        raise ValueError("update_annotation: only merchant and tags can change without a decision")
    if unknown:
        raise ValueError(f"update_annotation: disallowed column(s) {sorted(unknown)}")
    if patch.get("category") == UNCATEGORIZED:
        # Uncategorized has no subcategories; a stale one would label the row
        # with a category it does not belong to.
        patch = {**patch, "subcategory": None, "subcategory_id": None}

    set_clauses = [f"{col} = ?" for col in patch]
    values = list(patch.values())
    if decision:
        # The person's answer teaches again (write_common.bulk_guard marks the ones that do not).
        set_clauses += ["original_source = COALESCE(original_source, source)", "source = 'manual'", "no_teach = 0"]
    set_clauses.append("annotated_at = datetime('now')")

    conn.execute(
        f"UPDATE annotations SET {', '.join(set_clauses)} WHERE id = ?",
        [*values, annotation_id],
    )
    # A category other than Self Transfers on a payment that is in a transfer says it
    # is not one: the pair goes, whoever labelled this side before (this side is the
    # user's now, source manual).
    target = conn.execute("SELECT transaction_id FROM annotations WHERE id = ?", (annotation_id,)).fetchone()
    if target is not None:
        unpair_if_relabelled(conn, target["transaction_id"], patch.get("category"))
    # A correction is engagement; drop any lingering snooze so the flag never
    # outlives the reason it was set.
    conn.execute(
        "UPDATE transactions SET review_snoozed_at = NULL "
        "WHERE id = (SELECT transaction_id FROM annotations WHERE id = ?)",
        (annotation_id,),
    )


def get_annotation(conn: sqlite3.Connection, annotation_id: str) -> dict | None:
    row = conn.execute(
        "SELECT * FROM annotations WHERE id = ?", (annotation_id,)
    ).fetchone()
    return dict(row) if row else None


def get_annotation_by_transaction(conn: sqlite3.Connection, transaction_id: str) -> dict | None:
    row = conn.execute(
        "SELECT * FROM annotations WHERE transaction_id = ?", (transaction_id,)
    ).fetchone()
    return dict(row) if row else None


def _queue_condition(threshold: float, *, closed_months: bool = False) -> tuple[str, tuple]:
    """The one definition of "belongs in the review queue", over transactions t
    LEFT JOINed to annotations a. Two kinds of payment, in either direction:
    a machine label below the confidence bar (a guess to check), and anything
    not sorted by common.unsorted_sql (no annotation, or a NULL or Uncategorized
    category) whatever its source and confidence. So the queue is a superset of
    what the Dashboard and Money Map call not sorted, and a payment counted as
    unsorted can always be reached here. A label the user made or wrote a rule
    for is never a guess to check, whatever its confidence; only an
    Uncategorized one is still queued. A payment in a closed month cannot be
    answered, so it is never in the queue (it is back when the month reopens);
    `closed_months` asks the same of those too, for a screen that says what was checked."""
    guessers = sorted(REVIEWABLE_SOURCES - VERIFIED_SOURCES - {"user_rule"})
    placeholders = ",".join("?" for _ in guessers)
    sql = f"((a.source IN ({placeholders}) AND a.confidence < ?) OR {unsorted_sql('a')})"
    if not closed_months:
        sql = f"({sql} AND {OUTSIDE_CLOSED_MONTHS_SQL})"
    return sql, (*guessers, threshold)


def guess_condition(threshold: float, *, closed_months: bool = False) -> tuple[str, tuple]:
    """The queue's best guesses (same aliases as _queue_condition): the payments that
    have a category, count under it in every figure, and wait to be checked.
    `closed_months` takes in those a closed month keeps from the queue."""
    condition, params = _queue_condition(threshold, closed_months=closed_months)
    return f"({condition} AND NOT {unsorted_sql('a')})", params


_REVIEW_ITEMS = """
SELECT t.id AS transaction_id, t.txn_date, t.amount, t.debit_credit, t.raw_description,
       t.statement_id, t.counterparty_key, t.display_name, t.user_note, t.upi_meta,
       a.id AS annotation_id, a.merchant, a.category, a.subcategory, a.tags,
       COALESCE(a.confidence, 0.0) AS confidence, a.source, a.original_source,
       a.annotated_at, a.reasoning
FROM transactions t
LEFT JOIN annotations a ON a.transaction_id = t.id
"""


def list_review_queue(conn: sqlite3.Connection, threshold: float, month: str | None = None) -> list[dict]:
    """Payments that still need a human answer, keyed by transaction, most
    worth asking about first.

    Items without an annotation carry annotation_id/category/source None and
    confidence 0. Snoozed payments (skipped by the user) are excluded so a skip
    sticks across sessions; see snooze_transaction / count_snoozed. `month`
    (YYYY-MM) keeps to that month's payments.
    """
    condition, params = _in_month(_queue_condition(threshold), month)
    rows = conn.execute(
        f"""
        {_REVIEW_ITEMS}
        WHERE {condition} AND t.review_snoozed_at IS NULL
        -- Uncertainty x impact ordering: a wrong label on a large transaction
        -- costs more than one on a small one, so weight by log-amount instead of
        -- ranking purely by confidence.
        ORDER BY (1.0 - COALESCE(a.confidence, 0.0)) * ln(1.0 + abs(t.amount)) DESC, t.txn_date ASC, t.id
        """,
        params,
    ).fetchall()
    return [dict(row) for row in rows]


def review_items(conn: sqlite3.Connection, transaction_ids: list[str]) -> list[dict]:
    """These payments as review-queue items, whether they wait or not. One that is not in
    the ledger any more is left out."""
    rows = conn.execute(
        f"{_REVIEW_ITEMS} WHERE t.id IN (SELECT value FROM json_each(?))", (dump_string_list(transaction_ids),))
    return [dict(row) for row in rows]


def waiting_ids(conn: sqlite3.Connection, threshold: float, transaction_ids: list[str]) -> set[str]:
    """Which of these payments the review queue would ask about, by the same condition
    list_review_queue uses (snoozing aside: a skip hides a payment from Teach Me, it does
    not make it sorted)."""
    condition, params = _queue_condition(threshold)
    rows = conn.execute(
        "SELECT t.id FROM transactions t LEFT JOIN annotations a ON a.transaction_id = t.id "
        f"WHERE t.id IN (SELECT value FROM json_each(?)) AND {condition}",
        (dump_string_list(transaction_ids), *params),
    )
    return {row[0] for row in rows}


def count_in_review_queue(conn: sqlite3.Connection, threshold: float, transaction_ids: list[str]) -> int:
    """How many of these payments the review queue would ask about (waiting_ids)."""
    return len(waiting_ids(conn, threshold, transaction_ids))


def snooze_transaction(conn: sqlite3.Connection, transaction_id: str) -> bool:
    """Snooze a payment out of the review queue (a "skip" that sticks), whether
    or not it has an annotation. Idempotent; returns True when the payment
    exists. Caller commits."""
    cur = conn.execute(
        "UPDATE transactions SET review_snoozed_at = datetime('now') WHERE id = ?",
        (transaction_id,),
    )
    return cur.rowcount > 0


def _in_month(condition: tuple[str, tuple], month: str | None) -> tuple[str, tuple]:
    if month is None:
        return condition
    sql, params = condition
    return f"({sql} AND substr(t.txn_date, 1, 7) = ?)", (*params, month)


def waiting_by_month(conn: sqlite3.Connection, threshold: float) -> dict[str, int]:
    """How many payments list_review_queue holds for each month that has any."""
    condition, params = _queue_condition(threshold)
    return {row["month"]: row["n"] for row in conn.execute(
        f"""
        SELECT substr(t.txn_date, 1, 7) AS month, COUNT(*) AS n
        FROM transactions t
        LEFT JOIN annotations a ON a.transaction_id = t.id
        WHERE {condition} AND t.review_snoozed_at IS NULL
        GROUP BY 1 ORDER BY 1
        """,
        params,
    )}


def queue_counts(conn: sqlite3.Connection, threshold: float, month: str | None = None) -> dict:
    """How many payments wait in the queue, without loading it: `unsorted` have
    no real category (no guess, or Uncategorized), `guesses` have a machine
    label below the bar, `set_aside` are skipped ones that would otherwise be
    queued (`set_aside_unsorted` of them have no real category). The first two
    are what Teach Me will ask; unsorted, guesses and set_aside never overlap.
    `month` (YYYY-MM) counts that month alone."""
    condition, params = _in_month(_queue_condition(threshold), month)
    row = conn.execute(
        f"""
        SELECT
          COALESCE(SUM(t.review_snoozed_at IS NULL AND {unsorted_sql('a')}), 0) AS unsorted,
          COALESCE(SUM(t.review_snoozed_at IS NULL AND NOT {unsorted_sql('a')}), 0) AS guesses,
          COALESCE(SUM(t.review_snoozed_at IS NOT NULL), 0) AS set_aside,
          COALESCE(SUM(t.review_snoozed_at IS NOT NULL AND {unsorted_sql('a')}), 0) AS set_aside_unsorted
        FROM transactions t
        LEFT JOIN annotations a ON a.transaction_id = t.id
        WHERE {condition}
        """,
        params,
    ).fetchone()
    return {key: row[key] for key in ("unsorted", "guesses", "set_aside", "set_aside_unsorted")}


def sorted_counts_by_statement(conn: sqlite3.Connection, threshold: float) -> dict[str, int]:
    """Per statement, how many payments count as sorted: the ones Teach Me is
    not waiting on. The complement of _queue_condition, so "sorted" means the
    same thing here as on the review queue - a guess below the review bar and a
    payment with no real category are not sorted, and a skipped payment is
    exactly as sorted as it was before it was skipped."""
    condition, params = _queue_condition(threshold)
    rows = conn.execute(
        f"""
        SELECT t.statement_id, COALESCE(SUM(NOT {condition}), 0) AS n
        FROM transactions t
        LEFT JOIN annotations a ON a.transaction_id = t.id
        GROUP BY t.statement_id
        """,
        params,
    ).fetchall()
    return {row["statement_id"]: row["n"] for row in rows}


def sorted_payment_coverage(conn: sqlite3.Connection, threshold: float, model_version: str) -> tuple[int, int]:
    """(ready, total) over sorted payments, by the same definition as
    sorted_counts_by_statement: total is every sorted payment, ready the ones
    with a vector from the active embedding model. Only sorted payments serve
    as examples for matching, so a payment still waiting in Teach Me is neither."""
    condition, params = _queue_condition(threshold)
    row = conn.execute(
        f"""
        SELECT COALESCE(SUM(NOT {condition}), 0) AS total,
               COALESCE(SUM(NOT {condition} AND em.id IS NOT NULL), 0) AS ready
        FROM transactions t
        LEFT JOIN annotations a ON a.transaction_id = t.id
        LEFT JOIN embedding_meta em ON em.transaction_id = t.id AND em.model_version = ?
        """,
        (*params, *params, model_version),
    ).fetchone()
    return row["ready"], row["total"]


def count_snoozed(conn: sqlite3.Connection, threshold: float) -> int:
    """How many payments are set aside: snoozed and would otherwise be queued."""
    return queue_counts(conn, threshold)["set_aside"]


def unsnooze_all(conn: sqlite3.Connection, threshold: float) -> int:
    """Clear every snooze so skipped payments return to the queue. Returns how
    many came back (a snoozed payment that has since been answered is cleared
    too but not counted). A closed month's payments are left as they are, so a
    reopen finds them as they were. Caller commits."""
    came_back = count_snoozed(conn, threshold)
    conn.execute(
        f"UPDATE transactions AS t SET review_snoozed_at = NULL "
        f"WHERE review_snoozed_at IS NOT NULL AND {OUTSIDE_CLOSED_MONTHS_SQL}"
    )
    return came_back
