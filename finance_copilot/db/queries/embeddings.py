"""Embedding metadata and vec_items (sqlite-vec) query/upsert helpers."""
from __future__ import annotations

import json
import re
import sqlite3
import struct

import ulid

from finance_copilot.config import current_embedding_dim, current_embedding_model


def _serialize_embedding(embedding: list[float]) -> bytes:
    """Pack a list of floats into a compact binary blob for sqlite-vec."""
    return struct.pack(f"{len(embedding)}f", *embedding)


def stored_embedding(conn: sqlite3.Connection, transaction_id: str) -> list[float] | None:
    """The transaction's vector from the active model, or None when it has none.

    Re-evaluation queries with stored vectors: every machine-labeled row was
    embedded when it was annotated, so recomputing its vector is a network call
    for nothing, and "no stored vector" is the honest "retrieval can't run".
    """
    # embedding_meta is written only alongside a vector, and exists even when
    # the sqlite-vec extension (and so vec_items) is unavailable.
    if conn.execute(
        "SELECT 1 FROM embedding_meta WHERE transaction_id = ? AND model_version = ?",
        (transaction_id, current_embedding_model()),
    ).fetchone() is None:
        return None
    blob = conn.execute("SELECT embedding FROM vec_items WHERE transaction_id = ?", (transaction_id,)).fetchone()[0]
    return list(struct.unpack(f"{len(blob) // 4}f", blob))


def stored_embeddings(conn: sqlite3.Connection, transaction_ids: list[str]) -> dict[str, list[float]]:
    """stored_embedding for many payments at once: {transaction_id: vector} for
    those the active model has embedded. Raises sqlite3.OperationalError where
    sqlite-vec is not loaded."""
    out: dict[str, list[float]] = {}
    model = current_embedding_model()
    for i in range(0, len(transaction_ids), 500):
        chunk = transaction_ids[i : i + 500]
        marks = ",".join("?" * len(chunk))
        have = [
            r[0] for r in conn.execute(
                f"SELECT transaction_id FROM embedding_meta WHERE transaction_id IN ({marks}) AND model_version = ?",
                (*chunk, model),
            )
        ]
        if not have:
            continue
        for r in conn.execute(
            f"SELECT transaction_id, embedding FROM vec_items WHERE transaction_id IN ({','.join('?' * len(have))})",
            have,
        ):
            out[r[0]] = list(struct.unpack(f"{len(r[1]) // 4}f", r[1]))
    return out


def vec_dimension_changed(conn: sqlite3.Connection) -> bool:
    """Whether vec_items holds vectors of another size than the active model's, so
    ensure_vec_dimension would clear it. False when sqlite-vec isn't loaded (the
    table was never created)."""
    row = conn.execute(
        "SELECT sql FROM sqlite_master WHERE type='table' AND name='vec_items'"
    ).fetchone()
    if row is None:
        return False
    match = re.search(r"FLOAT\[(\d+)\]", row[0], re.IGNORECASE)
    return (int(match.group(1)) if match else None) != current_embedding_dim()


def has_embeddings(conn: sqlite3.Connection) -> bool:
    return conn.execute("SELECT EXISTS (SELECT 1 FROM embedding_meta)").fetchone()[0] == 1


def ensure_vec_dimension(conn: sqlite3.Connection) -> bool:
    """Rebuild vec_items when the active embedding model's dimension differs.

    vec0 virtual tables are fixed-dimension, so switching to a model with a
    different vector size (e.g. nomic 768 → bge-small 384) requires dropping and
    recreating the table. Old vectors are gone either way - they lived in a
    different vector space - and embedding_meta rows are cleared so re-embed
    treats everything as missing. Returns True when a rebuild happened.
    No-op (False) when sqlite-vec isn't loaded or the dimension already matches.
    """
    if not vec_dimension_changed(conn):
        return False
    conn.execute("DROP TABLE vec_items")
    conn.execute(
        f"CREATE VIRTUAL TABLE vec_items USING vec0("
        f"transaction_id TEXT PRIMARY KEY, embedding FLOAT[{current_embedding_dim()}])"
    )
    conn.execute("DELETE FROM embedding_meta")
    conn.commit()
    return True


def upsert_embedding(
    conn: sqlite3.Connection,
    transaction_id: str,
    embedding: list[float],
    model_version: str,
    text_hash: str,
) -> None:
    """Insert or replace embedding in vec_items and track in embedding_meta,
    with the model and the hash of the text it was built from."""
    blob = _serialize_embedding(embedding)
    # vec0 virtual tables reject INSERT OR REPLACE on an existing primary key
    # ("UNIQUE constraint failed"), so replace is delete + insert.
    conn.execute("DELETE FROM vec_items WHERE transaction_id = ?", (transaction_id,))
    conn.execute(
        "INSERT INTO vec_items (transaction_id, embedding) VALUES (?, ?)",
        (transaction_id, blob),
    )
    existing = conn.execute(
        "SELECT id FROM embedding_meta WHERE transaction_id = ?",
        (transaction_id,),
    ).fetchone()
    if existing:
        conn.execute(
            "UPDATE embedding_meta SET model_version = ?, text_hash = ?, created_at = datetime('now') "
            "WHERE transaction_id = ?",
            (model_version, text_hash, transaction_id),
        )
    else:
        meta_id = str(ulid.ULID())
        conn.execute(
            "INSERT INTO embedding_meta (id, transaction_id, model_version, text_hash) VALUES (?, ?, ?, ?)",
            (meta_id, transaction_id, model_version, text_hash),
        )


def delete_embeddings(conn: sqlite3.Connection, transaction_ids: list[str]) -> int:
    """Delete embedding rows for the given transactions. Returns embedding_meta rows deleted.

    vec_items is a virtual table that only exists when the sqlite-vec extension
    loaded; tolerate its absence so deletes work everywhere.
    """
    deleted = 0
    for start in range(0, len(transaction_ids), 500):  # one variable each, and a limit on them
        chunk = transaction_ids[start:start + 500]
        placeholders = ",".join("?" * len(chunk))
        deleted += conn.execute(
            f"DELETE FROM embedding_meta WHERE transaction_id IN ({placeholders})", chunk
        ).rowcount
        try:
            conn.execute(f"DELETE FROM vec_items WHERE transaction_id IN ({placeholders})", chunk)
        except sqlite3.OperationalError:
            pass  # sqlite-vec not loaded → table never created
    return deleted


def find_similar(
    conn: sqlite3.Connection,
    query_embedding: list[float],
    top_k: int = 5,
    exclude_transaction_ids: list[str] | None = None,
    before_txn_date: str | None = None,
) -> list[dict]:
    """Return top-k most similar transactions by cosine distance.

    Returns list of {transaction_id, distance} dicts.
    sqlite-vec MATCH returns cosine distance - lower means more similar.
    Cosine similarity = 1.0 - distance.

    before_txn_date restricts donors to transactions dated strictly earlier -
    used by the time-split eval harness to prevent retrieval leakage (a replayed
    transaction must never retrieve donors that didn't exist yet).
    """
    blob = _serialize_embedding(query_embedding)
    excluded = set(exclude_transaction_ids or [])
    # Over-fetch because post-MATCH filters drop candidates the vector index
    # already counted toward LIMIT: the model_version filter (always applied)
    # and, in the eval harness, the before_txn_date cutoff. After an embedding
    # model switch mid-re-embed, most nearest neighbours are stale-model rows;
    # a tight fetch would then quietly return 0-2 donors and the pipeline would
    # silently degrade to plain LLM. Widen the fetch whenever any post-filter is
    # in play (i.e. always) so top_k eligible donors survive filtering.
    fetch_limit = max(50, (top_k + len(excluded)) * 10)
    rows = conn.execute(
        "SELECT transaction_id, distance FROM vec_items WHERE embedding MATCH ? ORDER BY distance LIMIT ?",
        (blob, fetch_limit),
    ).fetchall()

    if not rows:
        return []

    candidate_ids = [row["transaction_id"] for row in rows if row["transaction_id"] not in excluded]
    if not candidate_ids:
        return []

    # The model-version join guards against mixing incompatible vector spaces:
    # vectors embedded by a different model must never match a query vector.
    query = (
        "SELECT t.id FROM transactions t "
        "JOIN embedding_meta em ON em.transaction_id = t.id "
        "WHERE t.id IN (SELECT value FROM json_each(?)) AND em.model_version = ?"
    )
    params: list = [json.dumps(candidate_ids), current_embedding_model()]
    if before_txn_date is not None:
        query += " AND t.txn_date < ?"
        params.append(before_txn_date)
    existing_ids = {r[0] for r in conn.execute(query, params).fetchall()}

    results = []
    for row in rows:
        tid = row["transaction_id"]
        if tid not in excluded and tid in existing_ids and len(results) < top_k:
            results.append(dict(row))
    return results


def get_embedding_stats(
    conn: sqlite3.Connection,
    statement_id: str,
) -> dict:
    """Return embedding counts for a statement: total transactions, embedded, annotated."""
    total = conn.execute(
        "SELECT COUNT(*) as cnt FROM transactions WHERE statement_id = ?",
        (statement_id,),
    ).fetchone()["cnt"]

    embedded = conn.execute(
        """SELECT COUNT(*) as cnt FROM embedding_meta em
           JOIN transactions t ON t.id = em.transaction_id
           WHERE t.statement_id = ?""",
        (statement_id,),
    ).fetchone()["cnt"]

    annotated = conn.execute(
        """SELECT COUNT(*) as cnt FROM annotations a
           JOIN transactions t ON t.id = a.transaction_id
           WHERE t.statement_id = ?""",
        (statement_id,),
    ).fetchone()["cnt"]

    return {"total": total, "embedded": embedded, "annotated": annotated}


def get_embedded_transaction_ids(
    conn: sqlite3.Connection,
    statement_id: str | None = None,
) -> set[str]:
    """Return set of transaction IDs that already have embeddings."""
    if statement_id:
        rows = conn.execute(
            """SELECT em.transaction_id FROM embedding_meta em
               JOIN transactions t ON t.id = em.transaction_id
               WHERE t.statement_id = ?""",
            (statement_id,),
        ).fetchall()
    else:
        rows = conn.execute("SELECT transaction_id FROM embedding_meta").fetchall()
    return {row["transaction_id"] for row in rows}
