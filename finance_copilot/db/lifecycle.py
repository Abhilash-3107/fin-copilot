"""Bring a freshly opened ledger in line with the running process.

Runs at app startup and again after an in-app restore swaps in a different
database, so both paths reconcile identically.
"""
from __future__ import annotations

import logging
import sqlite3

from finance_copilot.db.connection import init_db

logger = logging.getLogger(__name__)


def reconcile_database(conn: sqlite3.Connection, *, reset_llm_settings: bool = False) -> None:
    """Migrate, apply stored model config, fit the vector table, reap dead jobs.

    reset_llm_settings first returns the in-memory model config to its
    env/defaults, so a restored ledger's settings fully replace the old ones
    instead of layering over whatever the previous ledger had set.
    """
    from finance_copilot.api.routes.annotations import reap_interrupted_jobs
    from finance_copilot.config import Settings, settings
    from finance_copilot.db.queries.app_settings import (
        _LLM_KEYS,
        apply_llm_config,
        ensure_llm_provider_default,
    )
    from finance_copilot.db.queries.embeddings import ensure_vec_dimension

    init_db(conn)
    if reset_llm_settings:
        defaults = Settings()
        for key in _LLM_KEYS:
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
    if ensure_vec_dimension(conn):
        logger.warning(
            "embedding dimension changed - vector memory cleared; run a re-embed "
            "under Advanced in Settings > Categorising to rebuild RAG retrieval"
        )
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


def reconcile_derived(conn: sqlite3.Connection) -> None:
    """Re-derive stale parsed fields now; rebuild stale vectors in the background."""
    from finance_copilot.api.routes.embeddings import refresh_stale_embeddings_in_background
    from finance_copilot.config import settings
    from finance_copilot.pipeline.derived import reconcile_derived_data

    reconcile_derived_data(conn)
    if settings.embedding_provider != "none":
        refresh_stale_embeddings_in_background()
