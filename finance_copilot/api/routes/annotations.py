"""Annotation routes: create, patch, confirm, review-queue listing, and background jobs."""
from __future__ import annotations

import json
import logging
import sqlite3
import time
from typing import Literal

import ulid
from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Query
from pydantic import BaseModel, Field

from finance_copilot import changes
from finance_copilot.actions import ActionError
from finance_copilot.actions.write_labels import CHANGED_ELSEWHERE, deferred
from finance_copilot.api.deps import get_db
from finance_copilot.api.live_jobs import JobRunner, live_job_ids, tracks_live_job
from finance_copilot.changes import apply_now
from finance_copilot.config import settings
from finance_copilot.db.queries.accounts import with_account
from finance_copilot.db.queries.annotations import (
    get_annotation,
    get_annotation_by_transaction,
    list_review_queue,
    queue_counts,
)
from finance_copilot.db.queries.app_settings import get_confidence_threshold, get_dev_mode
from finance_copilot.db.queries.common import parse_string_list
from finance_copilot.db.queries.embeddings import find_similar
from finance_copilot.db.queries.feedback_stats import category_accuracy
from finance_copilot.db.queries.months import ids_touching_closed
from finance_copilot.db.queries.payee import payee_groups, payee_labels, with_payee
from finance_copilot.models.annotation import (
    Annotation,
    AnnotationCreate,
    AnnotationPatch,
    AutoAnnotateResult,
)
from finance_copilot.pipeline.annotate import (
    auto_annotate,
    rescore_review_queue,
)
from finance_copilot.pipeline.embed import (
    build_embed_text,
    get_embedding_single,
)
from finance_copilot.pipeline.review_queue import group_review_queue, take_whole_groups
from finance_copilot.pipeline.sources import MACHINE_SOURCES as _MACHINE_SOURCES
from finance_copilot.pipeline.suggestions import attach_suggestions

logger = logging.getLogger(__name__)

router = APIRouter()


class AutoAnnotateRequest(BaseModel):
    statement_id: str | None = None
    transaction_ids: list[str] | None = None


@router.post("/auto-annotate", response_model=AutoAnnotateResult)
def auto_annotate_endpoint(
    body: AutoAnnotateRequest,
    conn: sqlite3.Connection = Depends(get_db),
):
    """Synchronous annotation, for scripts and the CLI. Every UI entry point uses
    the job flow (POST /auto-annotate/jobs), which adds the single-job guard,
    progress, and the stale-job reaper; this path has none of them."""
    return auto_annotate(conn, body.statement_id, body.transaction_ids)


# Background work has no user waiting on each write, so it waits longer for
# the lock than a request does: a burst of request-path writes (a Teach me
# re-evaluation, say) must not fail a long annotation run.
_JOB_BUSY_TIMEOUT_MS = 30_000


def _open_job_connection() -> sqlite3.Connection:
    """Background tasks outlive the request's connection; open a fresh one."""
    from finance_copilot.db.connection import get_connection

    conn = get_connection()
    conn.execute(f"PRAGMA busy_timeout={_JOB_BUSY_TIMEOUT_MS}")
    return conn


def _embed_in_background(work: list) -> None:
    """The follow-up of a bulk edit, after the response: re-embed the relabelled rows so
    they serve as RAG donors, then let the new labels re-decide the machine labels they
    could change.

    A bulk edit can touch a thousand rows; embedding them inline kept the UI on
    "Applying..." for minutes. embed_transactions is best-effort (a dead
    provider leaves gaps that /embeddings/generate backfills).
    """
    conn = _open_job_connection()
    try:
        for item in work:
            item(conn)
    finally:
        conn.close()


# A job with a live worker in this process is never reaped (live_jobs), so
# this window only has to catch orphans: a worker that died, or a task that
# never got scheduled. Workers still heartbeat updated_at after every row, as
# a backstop that keeps the time window meaningful on its own (e.g. if a worker
# ever runs where this process's registry can't see it).
STALE_JOB_MINUTES = 10

# A sort the app was closed in the middle of is put back in line once; the
# second interruption ends it (migration 040 counts the starts).
MAX_SORT_ATTEMPTS = 2
GAVE_UP_SORTING = "Stopped: the app closed twice while categorising this statement. Use Categorise again."


def _reap_stale_jobs(conn: sqlite3.Connection) -> int:
    """Fail in-flight jobs with no live worker whose heartbeat has gone quiet
    past STALE_JOB_MINUTES: the worker died, or the task never got scheduled.

    Any observer (a status poll, a new job request, a page mount) can flip these
    to failed so nothing polls a zombie forever. A job whose worker is running
    in this process is skipped however long it has been quiet, so a slow call
    can never get a live job reaped and a duplicate run started beside it. So is
    a queued sorting job while the job runner is alive: it is waiting its turn
    behind the job ahead of it, however long that takes.
    Returns the number of jobs reaped. Caller commits.

    Reads before writing: polls are frequent and almost never find anything
    stale, so they shouldn't need the write lock at all. A WAL read never
    blocks; an unconditional UPDATE here once made every poll 500 with
    "database is locked" while the worker was mid-write.
    """
    live = live_job_ids()
    stale_where = (
        "WHERE status IN ('queued','running') "
        f"AND updated_at < datetime('now', '-{STALE_JOB_MINUTES} minutes')"
        + (f" AND id NOT IN ({','.join('?' * len(live))})" if live else "")
        + (" AND NOT (status = 'queued' AND kind = 'annotate')" if runner.alive else "")
    )
    if conn.execute(f"SELECT 1 FROM annotation_jobs {stale_where} LIMIT 1", live).fetchone() is None:
        return 0
    cur = conn.execute(
        "UPDATE annotation_jobs SET status='failed', "
        f"error='Stopped: categorising did not finish. Use Categorise again.', updated_at=datetime('now') {stale_where}",
        live,
    )
    return cur.rowcount


def reap_interrupted_jobs(conn: sqlite3.Connection) -> int:
    """Settle the jobs a previous process left in flight. Called at startup,
    after the data-folder lock is held: no other process owns this ledger, so a
    job still marked running was orphaned by the restart and will never finish.
    Left alone it would satisfy the single-job guard forever.

    A sorting job, queued or interrupted, goes back in line: the pipeline skips
    payments that already have a label, so running it again finishes the
    statement instead of losing the sort. Only once, though: a job already
    started twice (the app closed both times) fails, so a crash while sorting
    one statement cannot relaunch the same sort at every start. A re-embed or a
    model download was handed to a thread that no longer exists and fails (the
    person starts it again). Returns how many jobs failed."""
    requeued = conn.execute(
        "UPDATE annotation_jobs SET status='queued', processed=0, total=0, error=NULL, "
        "updated_at=datetime('now') "
        f"WHERE status = 'running' AND kind = 'annotate' AND attempts < {MAX_SORT_ATTEMPTS}"
    ).rowcount
    cur = conn.execute(
        "UPDATE annotation_jobs SET status='failed', updated_at=datetime('now'), error = "
        "CASE WHEN kind = 'annotate' THEN ? ELSE 'Stopped: the app closed before this finished. Start it again.' END "
        "WHERE status = 'running' OR (status = 'queued' AND kind != 'annotate')",
        (GAVE_UP_SORTING,),
    )
    conn.commit()
    if requeued or cur.rowcount:
        logger.info("Startup: requeued %d interrupted job(s), failed %d", requeued, cur.rowcount)
    return cur.rowcount


@tracks_live_job
def _run_annotation_job(
    job_id: str,
    statement_id: str | None,
    transaction_ids: list[str] | None,
) -> None:
    # The runner claimed the row (status 'running') before calling this.
    conn = _open_job_connection()
    try:
        last_commit = 0.0

        def progress(processed: int, total: int) -> None:
            nonlocal last_commit
            # Write at most ~once per second, and commit every write it makes.
            # A throttled UPDATE left uncommitted would hold the write lock into
            # the next slow LLM call and block every other writer.
            now = time.monotonic()
            if now - last_commit < 1.0 and processed != total:
                return
            conn.execute(
                "UPDATE annotation_jobs SET processed=?, total=?, updated_at=datetime('now') "
                "WHERE id = ? AND status = 'running'",
                (processed, total, job_id),
            )
            conn.commit()
            last_commit = now

        result = auto_annotate(conn, statement_id, transaction_ids, progress_cb=progress)
        conn.execute(
            """UPDATE annotation_jobs
               SET status='completed', processed=?, total=?, result=?, updated_at=datetime('now')
               WHERE id = ? AND status = 'running'""",
            (result.total_processed, result.total_processed, result.model_dump_json(), job_id),
        )
        conn.commit()
    except Exception as e:
        logger.exception("annotation job failed | job=%s", job_id)
        conn.rollback()
        conn.execute(
            "UPDATE annotation_jobs SET status='failed', error=?, updated_at=datetime('now') "
            "WHERE id = ? AND status = 'running'",
            (str(e), job_id),
        )
        conn.commit()
    finally:
        conn.close()


def enqueue_annotation_job(
    conn: sqlite3.Connection,
    statement_id: str | None,
    *,
    transaction_ids: list[str] | None = None,
    queue: bool = False,
) -> dict:
    """Record a sorting job and wake the job runner, which runs it in its turn.

    Single-user app: only one job runs at a time. By default a request that
    finds one in flight (a double-click, a click from another open tab)
    re-attaches to it instead of starting a duplicate, which would burn
    duplicate LLM calls and could overwrite a manual label created mid-run.
    With queue=True (a statement that just landed) the new job is recorded
    anyway and waits in line, so the statement is sorted once the jobs ahead of
    it finish.
    """
    # Reap + guard + insert must be atomic against a concurrent request (a
    # double-click or a second tab). SQLite serializes writes but not a
    # read-then-write across two connections: without a write lock held up
    # front, both requests could see no in-flight job and both insert, which is
    # the duplicate-LLM-burn the single-job guard exists to prevent.
    # BEGIN IMMEDIATE takes the write lock now, so the second request blocks
    # (busy_timeout) until the first commits and then sees its row.
    conn.execute("BEGIN IMMEDIATE")
    try:
        # An in-flight row with a quiet heartbeat is an orphan (worker died or
        # the task never got scheduled), not a running job. Fail it here rather
        # than re-attach, or it would block every future run until restart.
        _reap_stale_jobs(conn)

        # Attach to the job doing the work: with a queue behind it a waiting
        # row must never be what a caller thinks it is following.
        inflight = conn.execute(
            "SELECT id, status, kind, statement_id FROM annotation_jobs "
            "WHERE status IN ('queued','running') "
            "ORDER BY (status = 'running') DESC, created_at, id LIMIT 1"
        ).fetchone()
        if inflight is not None and not queue:
            conn.commit()
            # Say it's a re-attach and to what: the in-flight job may be a
            # different kind (a re-embed) or another statement's run, and the
            # caller must not present its result as the run it asked for.
            return {
                "job_id": inflight["id"],
                "status": inflight["status"],
                "kind": inflight["kind"],
                "statement_id": inflight["statement_id"],
                "attached": True,
            }

        job_id = str(ulid.ULID())
        conn.execute(
            "INSERT INTO annotation_jobs (id, statement_id, transaction_ids) VALUES (?, ?, ?)",
            (job_id, statement_id, json.dumps(transaction_ids) if transaction_ids is not None else None),
        )
        conn.commit()
    except Exception:
        conn.rollback()
        raise

    # Wake the runner only after the row is committed and the lock released, so
    # its own connection can't deadlock on our write lock.
    runner.wake()
    return {"job_id": job_id, "status": "queued"}


def _run_next_queued_job() -> bool:
    """Claim and run the oldest queued sorting job, if the way is clear. Returns
    whether one ran. The job runner's one unit of work.

    Held back while another job is running (a sort, a re-embed, a model
    download): those must not overlap. The look and the claim are one write
    transaction, and the claim only takes a row that is still queued, so two
    runners (a thread that outlived a restart, say) can never both run it.
    """
    conn = _open_job_connection()
    try:
        conn.execute("BEGIN IMMEDIATE")
        try:
            # The runner is the one observer that is always awake, so it reaps too:
            # a running row whose worker died would otherwise hold the line.
            _reap_stale_jobs(conn)
            if conn.execute("SELECT 1 FROM annotation_jobs WHERE status = 'running' LIMIT 1").fetchone():
                conn.commit()
                return False
            row = conn.execute(
                "SELECT id, statement_id, transaction_ids FROM annotation_jobs "
                "WHERE status = 'queued' AND kind = 'annotate' ORDER BY created_at, id LIMIT 1"
            ).fetchone()
            if row is None:
                conn.commit()
                return False
            claimed = conn.execute(
                "UPDATE annotation_jobs SET status='running', attempts = attempts + 1, "
                "updated_at=datetime('now') WHERE id = ? AND status = 'queued'",
                (row["id"],),
            ).rowcount
            conn.commit()
        except Exception:
            conn.rollback()
            raise
    finally:
        conn.close()
    if not claimed:
        return True  # another runner took it first: look again straight away
    transaction_ids = json.loads(row["transaction_ids"]) if row["transaction_ids"] else None
    # Looked up by name at call time so a test can stand in for the worker.
    _run_annotation_job(row["id"], row["statement_id"], transaction_ids)
    return True


# The one runner for this process; the app's lifespan starts and stops it.
runner = JobRunner(_run_next_queued_job)


@router.post("/auto-annotate/jobs", status_code=202)
def start_auto_annotate_job(
    body: AutoAnnotateRequest,
    conn: sqlite3.Connection = Depends(get_db),
):
    """Start auto-annotation in the background; poll GET /annotations/jobs/{id} for progress."""
    return enqueue_annotation_job(conn, body.statement_id, transaction_ids=body.transaction_ids)


@router.get("/jobs")
def list_active_annotation_jobs(active: int = 0, conn: sqlite3.Connection = Depends(get_db)):
    """List annotation jobs; with ?active=1 return only the in-flight one (if any).

    Lets the UI re-attach its progress card after a page reload: the server keeps
    working through a background job, but React job state is lost on refresh. Reaps
    stale jobs first so a refresh never resurfaces a zombie's progress card.
    """
    if _reap_stale_jobs(conn):
        conn.commit()
    # Active: the running job first, then the queue in the order it arrived, so
    # the progress card follows the work as it happens. History: newest first.
    where = "WHERE status IN ('queued','running')" if active else ""
    order = "(status = 'running') DESC, created_at ASC, id ASC" if active else "created_at DESC, id DESC"
    rows = conn.execute(f"SELECT * FROM annotation_jobs {where} ORDER BY {order}").fetchall()
    jobs = []
    for row in rows:
        job = dict(row)
        if job.get("result"):
            job["result"] = json.loads(job["result"])
        jobs.append(job)
    return jobs


@router.get("/jobs/{job_id}")
def get_annotation_job(job_id: str, conn: sqlite3.Connection = Depends(get_db)):
    # Apply the stale-heartbeat check so a client polling an orphaned job (worker
    # died, server still up) sees it resolve to 'failed' instead of spinning
    # forever on a zombie 'running' row.
    if _reap_stale_jobs(conn):
        conn.commit()
    row = conn.execute("SELECT * FROM annotation_jobs WHERE id = ?", (job_id,)).fetchone()
    if row is None:
        raise HTTPException(status_code=404, detail="Job not found")
    job = dict(row)
    if job.get("result"):
        job["result"] = json.loads(job["result"])
    return job


@router.post("", status_code=201)
def create_annotation(
    body: AnnotationCreate,
    conn: sqlite3.Connection = Depends(get_db),
):
    values = body.model_dump(exclude={"transaction_id", "source"})
    out, change_id = apply_now(conn, "set_category", {
        "transaction_ids": [body.transaction_id], "values": values, "how": "new", "source": body.source,
    })
    stored = get_annotation_by_transaction(conn, body.transaction_id)
    if stored is None:  # gone during the follow-up
        raise HTTPException(status_code=404, detail=CHANGED_ELSEWHERE)
    response = _as_response({k: v for k, v in stored.items() if k in Annotation.model_fields})
    response["change_id"] = change_id
    if body.source == "manual":
        response["reevaluated"] = out.reevaluated
    return response


def _annotation_or_404(conn: sqlite3.Connection, annotation_id: str) -> dict:
    found = get_annotation(conn, annotation_id)
    if found is None:
        raise HTTPException(status_code=404, detail=CHANGED_ELSEWHERE)
    return found


@router.patch("/{annotation_id}")
def patch_annotation(
    annotation_id: str,
    body: AnnotationPatch,
    conn: sqlite3.Connection = Depends(get_db),
):
    transaction_id = _annotation_or_404(conn, annotation_id)["transaction_id"]
    # Only fields the client actually sent are updated; an explicit null clears
    # the field (merchant/subcategory/tags are nullable, category/confidence are not).
    values = body.model_dump(exclude_unset=True)
    for field in ("category", "confidence"):
        if field in values and values[field] is None:
            raise HTTPException(status_code=422, detail=f"{field} cannot be null")
    out, change_id = None, None
    if set(values) == {"tags"}:
        out, change_id = apply_now(conn, "set_tags", {"transaction_id": transaction_id, "tags": values["tags"]})
    elif values:
        out, change_id = apply_now(
            conn, "set_category", {"transaction_ids": [transaction_id], "values": values, "how": "edit"})

    updated = _as_response(_annotation_or_404(conn, annotation_id))
    updated["reevaluated"] = out.reevaluated if out else []
    updated["change_id"] = change_id
    return updated


class ConfirmRequest(BaseModel):
    # The category the user saw and is vouching for. Machine labels can be
    # re-decided while a card is on screen; confirming must not stamp a label
    # the user never saw.
    category: str


def _answered(out, change_id: str | None) -> dict:
    """What every answer in Check says about itself. `undo_token` is the change's id."""
    return {
        "reevaluated": out.reevaluated, "reevaluation_failed": out.reevaluation_failed,
        "undo_token": change_id, "change_id": change_id,
    }


@router.post("/{annotation_id}/confirm")
def confirm_annotation(
    annotation_id: str,
    body: ConfirmRequest,
    conn: sqlite3.Connection = Depends(get_db),
):
    """Mark an annotation as confirmed by a human without changes.

    Records a 'confirmed' feedback event for the original (source, category),
    then sets confidence=1.0 and source='manual'. 409 when the stored category
    is no longer the one the user confirmed.
    """
    existing = _annotation_or_404(conn, annotation_id)
    out, change_id = apply_now(conn, "confirm_guess", {
        "items": [{"transaction_id": existing["transaction_id"], "category": body.category}],
        "guesses_only": False,
    })
    return {**_as_response(_annotation_or_404(conn, annotation_id)), **_answered(out, change_id)}


class GroupLabel(BaseModel):
    category: str
    subcategory: str | None = None
    merchant: str | None = None
    tags: list[str] | None = None


class BulkLabelRequest(BaseModel):
    transaction_ids: list[str]
    # The label on the card the user answered: confirming the group sends the
    # card's own label, so no member is stamped with a label nobody saw.
    label: GroupLabel


@router.post("/bulk-label")
def bulk_label(body: BulkLabelRequest, conn: sqlite3.Connection = Depends(get_db)):
    """One review answer for a group of transactions (the review queue's
    "apply to all payments to this payee"). Each member gets the label with
    the calibration feedback its own PATCH would record: 'confirmed' where its
    machine label already matched, 'corrected'/'refined' where it didn't. A
    member with no annotation gets a plain manual one and records no feedback,
    as no model guess was involved; if a sorting run annotated it a moment ago,
    it is corrected like any other member. So the review queue answers every
    card through here, one payment or many. Then the new labels re-decide the
    machine labels they could change. The response carries an undo_token for
    POST /review-queue/undo."""
    values = body.label.model_dump(exclude_unset=True)
    values.setdefault("subcategory", None)
    out, change_id = apply_now(
        conn, "set_category", {"transaction_ids": body.transaction_ids, "values": values})
    return {"updated": len(out.updated), **_answered(out, change_id)}


class SeenGuess(BaseModel):
    transaction_id: str
    # The label the person saw on it, which is the label they are vouching for.
    category: str
    subcategory: str | None = None


class ConfirmGuessesRequest(BaseModel):
    items: list[SeenGuess] = Field(min_length=1)


@router.post("/confirm-guesses")
def confirm_guesses(body: ConfirmGuessesRequest, conn: sqlite3.Connection = Depends(get_db)):
    """Confirm many best guesses in one answer, each keeping its own label, all of them
    or none. All rows are confirmed first and only then are other payments decided again,
    once, so machine labels elsewhere can differ from confirming one at a time.

    409 `guesses_changed` names the ids that are no longer a guess with the label sent,
    and 409 `month_closed` refuses a closed month; either way nothing is written. The one
    undo_token takes back all of it through POST /review-queue/undo. A payment linked to
    one in a closed month can be confirmed (its category stays, so no figure moves),
    though relabelling it is refused."""
    out, change_id = apply_now(conn, "confirm_guess", {"items": [i.model_dump() for i in body.items]})
    return {"updated": len(out.updated), **_answered(out, change_id)}


class BulkCategoryRequest(BaseModel):
    transaction_ids: list[str]
    category: str
    subcategory: str | None = None


@router.post("/bulk-category")
def bulk_set_category(
    body: BulkCategoryRequest,
    background_tasks: BackgroundTasks,
    conn: sqlite3.Connection = Depends(get_db),
):
    """Set a category on many transactions at once (4.12).

    Each transaction is annotated as a manual label: an unannotated one gets a
    new manual annotation, an already-annotated one is corrected via
    update_annotation (preserving original_source/history). Confidence is 1.0 -
    a human explicitly chose this. All or none for a closed month."""
    with deferred() as later:
        out, change_id = apply_now(conn, "set_category", {
            "transaction_ids": body.transaction_ids,
            "values": {"category": body.category, "subcategory": body.subcategory},
        })
    if later:
        background_tasks.add_task(_embed_in_background, later)
    return {"updated": len(out.updated), "skipped": out.skipped, "change_id": change_id}


class ApplySimilarRequest(BaseModel):
    transaction_ids: list[str]


@router.get("/{annotation_id}/similar")
def similar_candidates(
    annotation_id: str,
    conn: sqlite3.Connection = Depends(get_db),
):
    """Machine-labeled neighbours of this annotation's transaction, for bulk fix-up.

    A human correction is worth 5-20 corrections when propagated: return every
    machine-sourced annotation whose transaction is either ≥ apply_similar_floor
    cosine-similar or shares the same UPI counterparty identity. Human-sourced
    annotations are never offered for overwriting.
    """
    ann = get_annotation(conn, annotation_id)
    if ann is None:
        raise HTTPException(status_code=404, detail=CHANGED_ELSEWHERE)
    txn_row = conn.execute(
        "SELECT * FROM transactions WHERE id = ?", (ann["transaction_id"],)
    ).fetchone()
    if txn_row is None:
        raise HTTPException(status_code=404, detail="Transaction not found")
    txn = dict(txn_row)

    candidate_ids: dict[str, float | None] = {}  # transaction_id → similarity

    try:
        vec = get_embedding_single(build_embed_text(txn))
        for m in find_similar(conn, vec, top_k=50, exclude_transaction_ids=[txn["id"]]):
            similarity = 1.0 - m["distance"]
            if similarity >= settings.apply_similar_floor:
                candidate_ids[m["transaction_id"]] = round(similarity, 4)
    except Exception as e:
        logger.warning("apply-similar | embedding unavailable, identity-only | %s", e)

    # Same-counterparty candidates via the indexed, resolved counterparty_key
    # (truncation variants of one payee share it; see pipeline/counterparty.py).
    identity = txn["counterparty_key"]
    if identity is not None:
        rows = conn.execute(
            "SELECT id FROM transactions WHERE counterparty_key = ? AND id != ?",
            (identity, txn["id"]),
        ).fetchall()
        for r in rows:
            candidate_ids.setdefault(r["id"], None)

    if not candidate_ids:
        return []

    rows = conn.execute(
        """
        SELECT a.id AS annotation_id, a.category, a.subcategory, a.merchant, a.source,
               a.confidence, t.id AS transaction_id, t.txn_date, t.amount,
               t.debit_credit, t.raw_description, t.counterparty_key, t.display_name, t.user_note, t.upi_meta
        FROM annotations a JOIN transactions t ON t.id = a.transaction_id
        WHERE t.id IN (SELECT value FROM json_each(?))
        """,
        (json.dumps(list(candidate_ids)),),
    ).fetchall()

    out = []
    frozen = ids_touching_closed(conn, [r["transaction_id"] for r in rows])
    for r in rows:
        if r["source"] not in _MACHINE_SOURCES or r["transaction_id"] in frozen:
            continue
        item = dict(r)
        item["similarity"] = candidate_ids.get(r["transaction_id"])
        item["differs"] = (
            r["category"] != ann["category"] or r["subcategory"] != ann.get("subcategory")
        )
        out.append(item)
    # Different-label candidates first (the ones worth fixing), then by similarity.
    out.sort(key=lambda x: (not x["differs"], -(x["similarity"] or 0.0)))
    return with_payee(conn, out)


@router.post("/{annotation_id}/apply-to-similar")
def apply_to_similar(
    annotation_id: str,
    body: ApplySimilarRequest,
    background_tasks: BackgroundTasks,
    conn: sqlite3.Connection = Depends(get_db),
):
    """Copy this annotation's label onto the selected machine-labeled transactions.

    Each target is treated as a human decision (the user explicitly selected it):
    feedback is recorded against the target's machine source, source flips to
    manual (original_source preserved by update_annotation), confidence 1.0.
    The response carries an undo_token for POST /review-queue/undo.
    """
    with deferred() as later:
        out, change_id = apply_now(
            conn, "apply_to_similar", {"annotation_id": annotation_id, "transaction_ids": body.transaction_ids})
    if later:
        background_tasks.add_task(_embed_in_background, later)
    return {"applied": out.applied, "skipped": out.skipped, "undo_token": change_id, "change_id": change_id}


@router.get("/run-summary")
def run_summary_endpoint(
    statement_id: str | None = None,
    threshold: float | None = Query(None, ge=0.0, le=1.0, description="review-bar override for a live preview"),
    conn: sqlite3.Connection = Depends(get_db),
):
    """Run-level aggregation over stored reasoning traces (dev-mode insight surface).

    Stage funnel, similarity/confidence distributions drawn against their
    thresholds, and near-miss lists. Gated behind dev mode: without it, the trace
    detail this summarizes is never shown, so the summary would be misleading.
    Optional statement_id scopes it to one statement. `threshold` previews a
    candidate review bar (the Settings slider) without persisting it; when omitted
    the stored runtime threshold is used.
    """
    from finance_copilot.pipeline.run_summary import run_summary

    if not get_dev_mode(conn):
        raise HTTPException(status_code=404, detail="Developer mode is off")
    effective = threshold if threshold is not None else get_confidence_threshold(conn)
    return run_summary(conn, statement_id, threshold=effective)


@router.get("/learned-rules")
def learned_rules(conn: sqlite3.Connection = Depends(get_db)):
    """Merchant memories the pipeline would apply deterministically right now.

    Transparency for the learned-rule stage: each entry is a counterparty the
    user has verified enough times at high purity. Computed live from present-day
    annotations (no stored table), so correcting transactions is how a user
    changes or retires one.
    """
    from finance_copilot.db.queries.learned_rules import list_learned_rules

    rules = list_learned_rules(conn)
    # The key is internal; what a person reads is the payee's name, resolved the
    # same way every other screen does.
    labels = payee_labels(conn, [r.counterparty_key for r in rules])
    return [
        {
            "counterparty_key": r.counterparty_key,
            "payee": labels.get(r.counterparty_key, r.counterparty_key),
            "category": r.category,
            "subcategory": r.subcategory,
            "merchant": r.merchant,
            "support": r.support,
            "total": r.total,
            "purity": r.purity,
            "direction": r.direction,
        }
        for r in rules
    ]


@router.get("/accuracy")
def accuracy(conn: sqlite3.Connection = Depends(get_db)):
    """Per-category review accuracy (weakest first) with sample sizes (4.19).

    Built from human feedback on model labels; the dashboard shows the shakiest
    categories so the user knows where their corrections help most."""
    return category_accuracy(conn)


@router.delete("/learned-rules/{counterparty_key:path}")
def dismiss_learned_rule(
    counterparty_key: str,
    direction: Literal["debit", "credit"],
    conn: sqlite3.Connection = Depends(get_db),
):
    """Dismiss one learned rule (payee and direction) so it stops firing and drops
    off Settings. Learned rules are recomputed from verified labels, so the
    dismissal is a sticky suppression. Idempotent."""
    _, change_id = apply_now(conn, "forget_payee", {"counterparty_key": counterparty_key, "direction": direction})
    return {"change_id": change_id}


# The queue ships this many items at most (whole payee groups, so an answer to
# "all payments to X" never lands on a half-loaded group). With AI off every
# payment is queued, so the list must not grow with the ledger; the counts
# endpoint says how many wait in all.
REVIEW_QUEUE_PAGE = 200


@router.get("/review-queue")
def review_queue(conn: sqlite3.Connection = Depends(get_db)):
    dev_mode = get_dev_mode(conn)
    payees = payee_groups(conn)
    items = take_whole_groups(
        group_review_queue(list_review_queue(conn, get_confidence_threshold(conn)), payees.keys), REVIEW_QUEUE_PAGE
    )
    with_payee(conn, items)
    # A group with no UPI payee is still called one thing (what "the same for all" names).
    for item in items:
        if item["group_size"] > 1 and item["payee_all"] is None:
            item["payee_all"] = payees.labels[payees.keys[item["transaction_id"]]]
    with_account(conn, items)
    attach_suggestions(conn, items)
    for item in items:
        item["tags"] = parse_string_list(item.get("tags"))
        # Dev mode: surface the captured reasoning trace; otherwise drop the raw
        # column so the UI never sees it. Older rows have reasoning=NULL → None.
        raw = item.pop("reasoning", None)
        if dev_mode:
            try:
                item["reasoning"] = json.loads(raw) if raw else None
            except (TypeError, json.JSONDecodeError):
                item["reasoning"] = None
    return items


@router.get("/review-queue/counts")
def review_queue_counts(conn: sqlite3.Connection = Depends(get_db)):
    """What waits in the review queue, counted without loading it: payments with
    no real category (`unsorted`), machine guesses below the confidence bar
    (`guesses`), and payments the user set aside (`set_aside`, of which
    `set_aside_unsorted` have no real category). The queue list is capped, so
    this is also where its true size comes from."""
    return queue_counts(conn, get_confidence_threshold(conn))


@router.post("/review-queue/rescore", status_code=200)
def review_queue_rescore(conn: sqlite3.Connection = Depends(get_db)):
    """Re-decide every queued item with the deterministic stages (no LLM), so
    items that current rules, learned rules, or donors can now settle leave the
    queue. Also runs after a re-embed job."""
    changed = rescore_review_queue(conn)
    return {"resolved": sum(c["resolved"] for c in changed), "changed": len(changed)}


@router.post("/review-queue/unsnooze", status_code=200)
def review_queue_unsnooze(conn: sqlite3.Connection = Depends(get_db)):
    """Bring every snoozed item back into the review queue."""
    out, change_id = apply_now(conn, "unsnooze")
    return {"restored": out.restored, "change_id": change_id}


class SkipRequest(BaseModel):
    transaction_id: str


@router.post("/review-queue/skip", status_code=200)
def skip_review_item(body: SkipRequest, conn: sqlite3.Connection = Depends(get_db)):
    """Snooze one payment out of the review queue - a skip that persists across
    sessions instead of silently reappearing (4.15). Keyed by transaction so a
    payment with no annotation can be set aside too. Returns an undo_token."""
    _, change_id = apply_now(conn, "skip_item", {"transaction_id": body.transaction_id})
    return {"snoozed": True, "undo_token": change_id, "change_id": change_id}


class UndoRequest(BaseModel):
    token: str


@router.post("/review-queue/undo", status_code=200)
def undo_review_answer(body: UndoRequest, conn: sqlite3.Connection = Depends(get_db)):
    """Take back one answer: the one undo, under the name Check calls it by. What is still
    as the answer left it goes back (`restored`); what was edited since stays and is named
    (`left`). Then the labels made since that rested on the answer are decided again
    (`reevaluated`; `reevaluation_failed` when that could not run). 409 when nothing can be
    put back (`undo_changed` with the `changed` ids), the answer was already undone or is
    too old, or a month of it is closed."""
    try:
        done = changes.undo(conn, body.token)
    except ActionError as e:
        if e.code == "not_found":
            raise ActionError("conflict", "That answer can no longer be undone.") from e
        if "month" in e.extra:
            e.extra["code"] = "month_closed"
        elif "left" in e.extra:
            e.extra.update(
                code="undo_changed",
                changed=[item["transaction_id"] for item in e.extra["left"] if item["transaction_id"]])
        raise
    return {
        "restored": done.transactions,
        "left": done.left,
        "reevaluated": done.extra.get("reevaluated", []),
        "reevaluation_failed": done.extra.get("reevaluation_failed", False),
    }


def _as_response(row: dict) -> dict:
    row["tags"] = parse_string_list(row.get("tags"))
    return row
