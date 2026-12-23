"""Undo for Teach Me answers.

An answer (confirm, correct, hand label, group label, skip) changes three kinds
of stored state: annotation rows, a payment's snooze, and the review feedback
counters. Pairing two payments as a transfer (and unpairing them) also changes the
transfer link between them and the pairs the user took apart, so those are part of
a payment's snapshot too. Learned rules are computed from annotations, so restoring the rows
restores them too. `UndoCapture` snapshots that state before an answer and, once
`save` records what changed under a token, inside the transaction that made the
change, and extends that record inside the transaction that re-decides other payments:
a change is never committed without its undo. `undo` restores the recorded payments
exactly, or refuses when one of them has changed since. What the answer taught and
others have used since is the caller's to decide again (`undo` says what and when).

Records overlap when a later answer decided again a payment an earlier one had. They can
be undone in any order: an undo that finds such a payment further along leaves it, and
hands its own "before" to the next record, so the last undo puts it back. What an undo
itself decides again is written into the records that hold it (`CarriedRecords`). Only
decisions of the machine are passed on this way; a payment the person answered since
still refuses the undo.

Counters are recorded from the answer's own feedback calls (`capture.feedback`),
never by diffing the table, so an answer another request lands meanwhile is not
swept into this record. Embeddings (vec_items, embedding_meta) are not restored:
they describe the payment's text, not its label, so a stale one is harmless.

This is the small precursor of R7's change sets: it is isolated here so that
work can replace it. Only the last day and the last RETAIN_ANSWERS answers are kept.
"""
from __future__ import annotations

import json
import sqlite3
from collections.abc import Iterator

import ulid

from finance_copilot.db.queries.feedback_stats import record_feedback
from finance_copilot.pipeline.sources import MACHINE_SOURCES

RETAIN_ANSWERS = 50
RETAIN_DAYS = 1
_CHUNK = 500
_FEEDBACK_COLUMNS = ["confirmed", "refined", "corrected"]


class UndoError(Exception):
    """The answer cannot be undone. The message is written for the person; `changed` are
    the payments that are no longer as the answer left them."""

    def __init__(self, message: str, changed: list[str] | None = None):
        super().__init__(message)
        self.changed = changed or []


def _chunks(ids: list[str]):
    for i in range(0, len(ids), _CHUNK):
        yield ids[i : i + _CHUNK]


def _snapshot(conn: sqlite3.Connection, transaction_ids: list[str]) -> dict[str, dict]:
    """{transaction_id: {"annotation": whole row or None, "snoozed_at": str or None,
    "link": the transfer link row or None, "unpaired": [partner ids]}} for every
    payment that exists."""
    out: dict[str, dict] = {}
    for chunk in _chunks(transaction_ids):
        marks = ",".join("?" * len(chunk))
        for row in conn.execute(f"SELECT id, review_snoozed_at FROM transactions WHERE id IN ({marks})", chunk):
            out[row["id"]] = {"annotation": None, "snoozed_at": row["review_snoozed_at"], "link": None, "unpaired": []}
        for row in conn.execute(f"SELECT * FROM annotations WHERE transaction_id IN ({marks})", chunk):
            out[row["transaction_id"]]["annotation"] = dict(row)
        for row in conn.execute(
            f"SELECT * FROM transaction_links WHERE link_type = 'transfer' AND (txn_a IN ({marks}) OR txn_b IN ({marks}))",
            (*chunk, *chunk),
        ):
            for side in (row["txn_a"], row["txn_b"]):
                if side in out:
                    out[side]["link"] = dict(row)
        for row in conn.execute(
            f"SELECT txn_a, txn_b FROM transfer_unpaired WHERE txn_a IN ({marks}) OR txn_b IN ({marks}) "
            "ORDER BY txn_a, txn_b",
            (*chunk, *chunk),
        ):
            for side, partner in ((row["txn_a"], row["txn_b"]), (row["txn_b"], row["txn_a"])):
                if side in out:
                    out[side]["unpaired"].append(partner)
    return out


def _with_partners(conn: sqlite3.Connection, transaction_ids: list[str]) -> list[str]:
    """These payments and the payments they are paired with in a transfer. An answer
    that gives a paired payment another category takes the pair apart, which changes
    the partner too (its pair label goes), so the partner is part of what an undo
    must put back."""
    out = list(dict.fromkeys(transaction_ids))
    for chunk in _chunks(list(out)):
        marks = ",".join("?" * len(chunk))
        for row in conn.execute(
            f"SELECT txn_a, txn_b FROM transaction_links WHERE link_type = 'transfer' "
            f"AND (txn_a IN ({marks}) OR txn_b IN ({marks}))",
            (*chunk, *chunk),
        ):
            out.extend(t for t in (row["txn_a"], row["txn_b"]) if t not in out)
    return out


def _complete(state: dict | None) -> dict | None:
    """A snapshot stored before pairing existed has no link or unpaired entry."""
    if state is None:
        return None
    return {"link": None, "unpaired": [], **state}


class UndoCapture:
    """Snapshot before an answer; `save` stores the record and returns its token.

    `transaction_ids` are the payments the answer is about, and the payments
    they are paired with in a transfer (an answer can take a pair apart). The
    ones it may cause to be re-decided are added with `include`, once they are
    known and before anything re-decides them (they are only recorded if they
    changed).
    The answer's calibration counters go through `feedback`.
    """

    def __init__(self, conn: sqlite3.Connection, transaction_ids: list[str]):
        self._ids = _with_partners(conn, transaction_ids)
        self._before = _snapshot(conn, self._ids)
        # (source, category) -> what this answer added, and the row as it was
        self._counters: dict[tuple[str, str], dict] = {}
        # {payment: its state after the answer}, of the payments recorded so far
        self._after: dict[str, dict | None] = {}
        self._feedback: list[dict] = []
        self._token: str | None = None

    def include(self, conn: sqlite3.Connection, transaction_ids: list[str]) -> None:
        """Also watch these payments: snapshot them now, as they are before any change."""
        new = [t for t in _with_partners(conn, transaction_ids) if t not in self._before]
        self._ids.extend(new)
        self._before.update(_snapshot(conn, new))

    def feedback(self, conn: sqlite3.Connection, source: str, category: str, feedback_type: str) -> None:
        """record_feedback, noting that this answer is what added the count."""
        key = (source, category)
        if key not in self._counters:
            row = conn.execute(
                "SELECT updated_at FROM feedback_stats WHERE source = ? AND category = ?", key
            ).fetchone()
            self._counters[key] = {
                "delta": [0, 0, 0],
                "updated_at": row["updated_at"] if row else None,
            }
        self._counters[key]["delta"][_FEEDBACK_COLUMNS.index(feedback_type)] += 1
        record_feedback(conn, source, category, feedback_type)

    def save(self, conn: sqlite3.Connection, transaction_ids: list[str] | None = None) -> str:
        """Record what has changed since the snapshot, in the transaction that changed it
        (the caller commits). The first call covers the answer. A later one adds the
        payments named, which have been re-decided since; what is already recorded stays
        as the answer left it."""
        ids = self._ids if transaction_ids is None else _with_partners(conn, transaction_ids)
        now = _snapshot(conn, ids)
        self._after.update({
            tid: now.get(tid) for tid in ids
            if tid in self._before and (transaction_ids is None or tid not in self._after)
        })
        rows = [
            {"transaction_id": tid, "before": self._before[tid], "after": after}
            for tid, after in self._after.items()
            if self._before[tid] != after
        ]
        if self._token is None:
            for (source, category), counter in self._counters.items():
                row = conn.execute(
                    "SELECT updated_at FROM feedback_stats WHERE source = ? AND category = ?", (source, category)
                ).fetchone()
                self._feedback.append({
                    "source": source, "category": category, **counter,
                    "updated_after": row["updated_at"] if row else None,
                })
        changes = json.dumps({"rows": rows, "feedback": self._feedback})
        if self._token is not None:
            conn.execute("UPDATE review_undo SET changes = ? WHERE token = ?", (changes, self._token))
            return self._token
        self._token = str(ulid.ULID())
        conn.execute("INSERT INTO review_undo (token, changes) VALUES (?, ?)", (self._token, changes))
        conn.execute(f"DELETE FROM review_undo WHERE created_at < datetime('now', '-{RETAIN_DAYS} days')")
        conn.execute(
            "DELETE FROM review_undo WHERE rowid NOT IN (SELECT rowid FROM review_undo ORDER BY rowid DESC LIMIT ?)",
            (RETAIN_ANSWERS,),
        )
        return self._token

    def finish(self, conn: sqlite3.Connection) -> str:
        """`save` and commit, for an answer that causes no re-decision."""
        token = self.save(conn)
        conn.commit()
        return token


def _live_records(conn: sqlite3.Connection, but: str | None = None) -> Iterator[tuple[str, dict]]:
    """(token, changes) of every answer not undone yet."""
    for row in conn.execute("SELECT token, changes FROM review_undo WHERE undone_at IS NULL AND token IS NOT ?", (but,)):
        yield row["token"], json.loads(row["changes"])


def _rewrite(conn: sqlite3.Connection, records: dict[str, dict]) -> None:
    for token, changes in records.items():
        conn.execute("UPDATE review_undo SET changes = ? WHERE token = ?", (json.dumps(changes), token))


def _later_link(records: dict[str, dict], transaction_id: str, left: dict, now: dict | None) -> tuple | None:
    """The record that took `transaction_id` on from the state `left`, when later answers'
    decisions lead from there to `now`: (token, its row), else None."""
    first, state, seen = None, _complete(left), set()
    while state != now:
        step = next(
            (
                (token, row)
                for token, changes in records.items() if token not in seen
                for row in changes["rows"]
                if row["transaction_id"] == transaction_id and _complete(row["before"]) == state
                and ((row["after"] or {}).get("annotation") or {}).get("source") in MACHINE_SOURCES
            ),
            None,
        )
        if step is None:
            return None
        first = first or step
        seen.add(step[0])
        state = _complete(step[1]["after"])
    return first


class CarriedRecords:
    """For decisions no new answer owns (those after an undo): the live records that hold
    a rewritten payment as it was are brought up to what it is now. The same calls as
    UndoCapture, inside the transaction that rewrites."""

    def __init__(self):
        self._before: dict[str, dict] = {}

    def include(self, conn: sqlite3.Connection, transaction_ids: list[str]) -> None:
        self._before = _snapshot(conn, _with_partners(conn, transaction_ids))

    def save(self, conn: sqlite3.Connection, transaction_ids: list[str]) -> None:
        now = _snapshot(conn, list(self._before))
        touched = {}
        for token, changes in _live_records(conn):
            for row in changes["rows"]:
                tid = row["transaction_id"]
                if tid in self._before and _complete(row["after"]) == self._before[tid] != now.get(tid):
                    row["after"] = now.get(tid)
                    touched[token] = changes
        _rewrite(conn, touched)


def _write_annotation(conn: sqlite3.Connection, transaction_id: str, row: dict | None) -> None:
    """Make a payment's annotation exactly `row` (None: no annotation). The
    column names come from the row snapshot, which came from the table itself."""
    if row is None:
        conn.execute("DELETE FROM annotations WHERE transaction_id = ?", (transaction_id,))
        return
    columns = list(row)
    names = ", ".join(f'"{c}"' for c in columns)
    assignments = ", ".join(f'"{c}" = excluded."{c}"' for c in columns if c != "transaction_id")
    conn.execute(
        f"INSERT INTO annotations ({names}) VALUES ({', '.join('?' * len(columns))}) "
        f"ON CONFLICT(transaction_id) DO UPDATE SET {assignments}",
        [row[c] for c in columns],
    )


def _restore_transfers(conn: sqlite3.Connection, states: list[tuple[str, dict]]) -> None:
    """Put the transfer links and the user's unpairings of these payments back as
    they were: first clear what is there, then write what each had before."""
    for tid, _ in states:
        conn.execute(
            "DELETE FROM transaction_links WHERE link_type = 'transfer' AND (txn_a = ? OR txn_b = ?)", (tid, tid)
        )
        conn.execute("DELETE FROM transfer_unpaired WHERE txn_a = ? OR txn_b = ?", (tid, tid))
    for tid, before in states:
        link = before["link"]
        if link:
            conn.execute(
                "INSERT OR IGNORE INTO transaction_links (id, txn_a, txn_b, link_type, note, created_at) "
                "VALUES (?, ?, ?, ?, ?, ?)",
                (link["id"], link["txn_a"], link["txn_b"], link["link_type"], link["note"], link["created_at"]),
            )
        for partner in before["unpaired"]:
            low, high = sorted((tid, partner))
            conn.execute("INSERT OR IGNORE INTO transfer_unpaired (txn_a, txn_b) VALUES (?, ?)", (low, high))


def _refuse_a_transfer_inside_one_account(conn: sqlite3.Connection, states: list[dict]) -> None:
    """Money does not transfer within an account. A statement moved since the answer
    can put the two payments of a link this undo would restore into one account (the
    move took the pair apart for that reason), so the undo is refused rather than
    bringing the pair back."""
    for state in states:
        link = state["link"]
        if not link:
            continue
        accounts = {
            row["account_id"]
            for row in conn.execute(
                "SELECT s.account_id FROM transactions t JOIN statements s ON s.id = t.statement_id "
                "WHERE t.id IN (?, ?)", (link["txn_a"], link["txn_b"]),
            )
        }
        if len(accounts) == 1:
            raise UndoError(
                "Those transactions have changed since, so this answer can't be undone.",
                [link["txn_a"], link["txn_b"]],
            )


def _taught(rows: list[dict]) -> list[tuple[str, str]]:
    """The labels an answer gave as the user's own, which undoing it takes away."""
    taught = []
    for row in rows:
        before, after = ((row[side] or {}).get("annotation") for side in ("before", "after"))
        if after and after["source"] == "manual" and (
            not before or (before["source"], before["category"]) != ("manual", after["category"])
        ):
            taught.append((row["transaction_id"], after["category"]))
    return taught


def undo(conn: sqlite3.Connection, token: str) -> dict:
    """Restore the state an answer changed. Returns {restored: the payments put back,
    since: when the answer was given, taught: [(payment, category)] the user's labels
    that the undo has taken away}.
    Raises UndoError when the token is unknown, expired, already used, or a
    payment it covers has changed since (nothing is then restored). The check
    and the restore are one transaction under the write lock, so nothing can
    change a payment between them. Commits."""
    conn.commit()  # no read transaction left open: BEGIN IMMEDIATE must be the first
    conn.execute("BEGIN IMMEDIATE")
    try:
        record = conn.execute(
            "SELECT undone_at, changes, created_at FROM review_undo WHERE token = ?", (token,)
        ).fetchone()
        if record is None:
            raise UndoError("That answer can no longer be undone.")
        if record["undone_at"] is not None:
            raise UndoError("That answer was already undone.")
        changes = json.loads(record["changes"])

        now = _snapshot(conn, [row["transaction_id"] for row in changes["rows"]])
        others = dict(_live_records(conn, but=token))
        rows, handed_on, changed = [], {}, []
        for row in changes["rows"]:
            tid = row["transaction_id"]
            if now.get(tid) == _complete(row["after"]):
                rows.append(row)
            elif link := _later_link(others, tid, row["after"], now.get(tid)):
                link[1]["before"] = row["before"]
                handed_on[link[0]] = others[link[0]]
            else:
                changed.append(tid)
        if changed:
            raise UndoError("Those transactions have changed since, so this answer can't be undone.", changed)

        _refuse_a_transfer_inside_one_account(conn, [_complete(row["before"]) for row in rows])
        _restore_transfers(conn, [(row["transaction_id"], _complete(row["before"])) for row in rows])
        for row in rows:
            tid, before = row["transaction_id"], row["before"]
            _write_annotation(conn, tid, before["annotation"])
            conn.execute("UPDATE transactions SET review_snoozed_at = ? WHERE id = ?", (before["snoozed_at"], tid))
        _rewrite(conn, handed_on)
        for entry in changes["feedback"]:
            _subtract_feedback(conn, entry)
        conn.execute("UPDATE review_undo SET undone_at = datetime('now') WHERE token = ?", (token,))
        conn.commit()
    except BaseException:
        conn.rollback()
        raise
    return {
        "restored": [row["transaction_id"] for row in rows],
        "since": record["created_at"],
        "taught": _taught(changes["rows"]),
    }


def _subtract_feedback(conn: sqlite3.Connection, entry: dict) -> None:
    """Take the answer's share back out of one counter row, leaving what other
    answers added; the row goes when nothing is left on it."""
    confirmed, refined, corrected = entry["delta"]
    conn.execute(
        "UPDATE feedback_stats SET confirmed = MAX(confirmed - ?, 0), refined = MAX(refined - ?, 0), "
        "corrected = MAX(corrected - ?, 0) WHERE source = ? AND category = ?",
        (confirmed, refined, corrected, entry["source"], entry["category"]),
    )
    # Put the timestamp back too, unless another answer touched the row since.
    if entry.get("updated_at"):
        conn.execute(
            "UPDATE feedback_stats SET updated_at = ? WHERE source = ? AND category = ? AND updated_at = ?",
            (entry["updated_at"], entry["source"], entry["category"], entry["updated_after"]),
        )
    # Only an undo leaves a row with nothing on it, whichever answer made the row: it goes.
    conn.execute(
        "DELETE FROM feedback_stats WHERE source = ? AND category = ? "
        "AND confirmed = 0 AND refined = 0 AND corrected = 0",
        (entry["source"], entry["category"]),
    )
