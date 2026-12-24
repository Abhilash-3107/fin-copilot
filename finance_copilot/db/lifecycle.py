"""Bring a freshly opened ledger in line with the running process.

Runs at app startup and again after an in-app restore swaps in a different
database, so both paths reconcile identically.
"""
from __future__ import annotations

import logging
import sqlite3

from finance_copilot.db.connection import init_db

logger = logging.getLogger(__name__)


def reconcile_database(conn: sqlite3.Connection, *, after_restore: bool = False) -> None:
    """Migrate, apply stored model config, fit the vector table, reap dead jobs.

    after_restore first returns the in-memory model config to its env/defaults,
    so a restored ledger's settings fully replace the old ones instead of layering
    over whatever the previous ledger had set.
    """
    from finance_copilot.api.routes.annotations import reap_interrupted_jobs
    from finance_copilot.changes.store import prune as prune_changes
    from finance_copilot.chat.asked import drop_orphaned
    from finance_copilot.config import Settings, settings
    from finance_copilot.db.queries.app_settings import (
        KEY_FIRST,
        apply_llm_config,
        ensure_llm_provider_default,
    )
    from finance_copilot.db.queries.statement_bin import purge_expired
    from finance_copilot.db.restore_points import finish_pending_cleanup, prune_restore_points

    init_db(conn)
    if after_restore:
        defaults = Settings()
        for key in KEY_FIRST:
            setattr(settings, key, getattr(defaults, key))
    # First run only: pick "ollama" vs "none" from a one-shot probe so a machine
    # without Ollama starts in the honest no-AI tier instead of timing out per
    # request.
    ensure_llm_provider_default(conn)
    conn.commit()
    # Stored BYOM/LLM overrides onto the live settings, so the pipeline uses the
    # user's provider choice from the next request.
    apply_llm_config(conn)
    # The vector table must match the active embedding model's dimension.
    _fit_vector_table(conn, after_restore=after_restore)
    # Thirty days pass whether or not anything else is deleted meanwhile.
    purge_expired(conn)
    prune_changes(conn)
    conn.commit()
    if not after_restore:  # a restore has just pruned, sparing the point it came from
        prune_restore_points()
        finish_pending_cleanup(conn)
    # Jobs still marked in-flight were orphaned by a previous process, or were
    # in flight when a restored snapshot was taken; either way nothing is
    # working on them. A re-embed or a download fails (it would block the
    # single-job guard forever). A sorting job, waiting or cut off mid-run, goes
    # back in line and the job runner runs it against this ledger - after a
    # restore that is the restored ledger, whose half-sorted statement it
    # finishes. A queued row naming a statement the ledger does not have finds
    # nothing to sort and completes.
    reaped = reap_interrupted_jobs(conn)
    if reaped:
        logger.warning("failed %d background job(s) orphaned by the previous process", reaped)
    # Parsed description fields and vectors follow the code that derives them: a
    # parser or embed-text upgrade re-derives on the next launch, no manual step.
    reconcile_derived(conn)
    drop_orphaned(conn)


def _fit_vector_table(conn: sqlite3.Connection, *, after_restore: bool) -> None:
    """Clear the vector memory when the active model's vectors are another size. A
    restore point is saved first; when it cannot be, the memory stays as it is and the
    app starts anyway. After a restore there is nothing to save: the file the ledger
    came from still holds these vectors."""
    from finance_copilot.db.queries.embeddings import (
        ensure_vec_dimension,
        has_embeddings,
        vec_dimension_changed,
    )
    from finance_copilot.db.restore_points import RestorePointError, create_restore_point

    if not vec_dimension_changed(conn):
        return
    if has_embeddings(conn) and not after_restore:
        try:
            create_restore_point(conn, reason="clear_matching", label="Before clearing matching for a new model")
        except RestorePointError:
            logger.warning("embedding dimension changed, but the old vector memory was kept: no restore point")
            return
    ensure_vec_dimension(conn)
    logger.warning(
        "embedding dimension changed - vector memory cleared; run a re-embed "
        "under Advanced in Settings > Categorising to rebuild RAG retrieval"
    )


def reconcile_derived(conn: sqlite3.Connection) -> None:
    """Re-derive stale parsed fields now; rebuild stale vectors in the background."""
    from finance_copilot.api.routes.embeddings import refresh_stale_embeddings_in_background
    from finance_copilot.config import settings
    from finance_copilot.pipeline.derived import reconcile_derived_data

    reconcile_derived_data(conn)
    if settings.embedding_provider != "none":
        refresh_stale_embeddings_in_background()
