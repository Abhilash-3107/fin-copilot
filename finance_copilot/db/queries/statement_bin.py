"""The statement bin: a deleted statement can be put back for KEEP_DAYS days.

Deleting moves the statement's rows out of the live tables into one statement_bin row,
so no query has to leave deleted statements out. What goes with it: its account, its
payments (with their notes, names and skips), their labels, vectors and group
memberships, their links, the user's unpairings, and what the delete changed elsewhere
(a partner's pair label, and pairs that became unambiguous without these payments).

Putting back is the exact reverse when nothing happened in between. When something did,
what is in the ledger now wins:
- the same file added again: refused, the new copy has to be deleted first;
- some of its payments added by another file since: those stay as they are and take over
  the work done on the returning copies, as when a statement is moved between accounts;
- a partner that is paired or labelled by the user now: the returning side goes to To sort;
- a deleted group or merged category: the membership is dropped, the label keeps its words;
- a month closed since: refused, naming the month.

A link between two statements that are both in the bin waits with the one still there, so
they can be put back in either order.
"""
from __future__ import annotations

import base64
import json
import sqlite3
from collections.abc import Iterable

from finance_copilot.db.queries.accounts import (
    account_labels,
    accounts_with_number,
    delete_empty_accounts,
)
from finance_copilot.db.queries.categories import with_current_category
from finance_copilot.db.queries.common import dump_string_list, parse_string_list
from finance_copilot.db.queries.months import closed_months, refuse_closed
from finance_copilot.db.queries.transactions import delete_payments, merge_duplicate_payments
from finance_copilot.db.queries.transfers import (
    LINK_TYPE,
    PAIR_SOURCE,
    SELF_CATEGORY,
    candidate_pairs,
    transfer_link,
    unpair,
)
from finance_copilot.pipeline.dedup import payments_account_already_has
from finance_copilot.pipeline.pairing import pair_transfers_locked
from finance_copilot.pipeline.sources import USER_LABEL_SOURCES

KEEP_DAYS = 30
_KEPT = f"deleted_at > datetime('now', '-{KEEP_DAYS} days')"
_CHUNK = 400


class BinError(Exception):
    """A statement cannot be put back. The message is written for the person."""

    def __init__(self, code: str, detail: str):
        super().__init__(detail)
        self.code = code
        self.detail = detail


def _select(conn: sqlite3.Connection, sql: str, ids: list[str]) -> list[dict]:
    """Rows of `sql`, whose {ids} is an IN list, over any number of ids."""
    rows: list[dict] = []
    for start in range(0, len(ids), _CHUNK):
        chunk = ids[start:start + _CHUNK]
        marks = ",".join("?" * len(chunk))
        rows += [dict(r) for r in conn.execute(sql.format(ids=marks), chunk * sql.count("{ids}"))]
    return rows


def _insert(conn: sqlite3.Connection, table: str, row: dict) -> None:
    """Insert a saved row by its column names, leaving out any the table has lost."""
    have = {r["name"] for r in conn.execute(f"PRAGMA table_info({table})")}
    columns = [c for c in row if c in have]
    conn.execute(
        f"INSERT INTO {table} ({', '.join(columns)}) VALUES ({', '.join('?' * len(columns))})",
        [row[c] for c in columns],
    )


def _exists(conn: sqlite3.Connection, table: str, row_id: str) -> bool:
    return conn.execute(f"SELECT 1 FROM {table} WHERE id = ?", (row_id,)).fetchone() is not None


# --- delete ---------------------------------------------------------------------------


def move_to_bin(conn: sqlite3.Connection, statement_id: str, *, account_label: str, span: str) -> None:
    """Delete a statement, keeping it in the bin. The caller holds the write lock, has
    checked that the delete is allowed, and commits."""
    contents = _capture(conn, statement_id)
    ids = [t["id"] for t in contents["transactions"]]
    delete_payments(conn, ids)
    conn.execute("DELETE FROM statements WHERE id = ?", (statement_id,))
    delete_empty_accounts(conn)
    # Its sort that was still waiting has nothing left to sort.
    contents["was_waiting_to_sort"] = conn.execute(
        "DELETE FROM annotation_jobs WHERE statement_id = ? AND status = 'queued' AND kind = 'annotate'",
        (statement_id,),
    ).rowcount > 0
    contents["pairs_made"] = _pair_what_is_left(conn)
    conn.execute(
        "INSERT OR REPLACE INTO statement_bin (statement_id, account_label, span, payments, contents) "
        "VALUES (?, ?, ?, ?, ?)",
        (statement_id, account_label, span, len(ids), json.dumps(contents)),
    )
    purge_expired(conn)


def _snapshot(conn: sqlite3.Connection, transaction_ids: list[str]) -> dict[str, dict]:
    """{transaction_id: {"annotation": whole row or None, "snoozed_at": str or None,
    "link": the transfer link row or None, "unpaired": [partner ids]}} for every
    payment that exists."""
    out: dict[str, dict] = {}
    for start in range(0, len(transaction_ids), _CHUNK):
        chunk = transaction_ids[start:start + _CHUNK]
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


def _capture(conn: sqlite3.Connection, statement_id: str) -> dict:
    statement = dict(conn.execute("SELECT * FROM statements WHERE id = ?", (statement_id,)).fetchone())
    account = conn.execute("SELECT * FROM accounts WHERE id = ?", (statement["account_id"],)).fetchone()
    # In the order they are stored: the balance check follows it.
    transactions = [dict(r) for r in conn.execute(
        "SELECT * FROM transactions WHERE statement_id = ? ORDER BY rowid", (statement_id,))]
    ids = [t["id"] for t in transactions]
    links = {r["id"]: r for r in _select(
        conn, "SELECT * FROM transaction_links WHERE txn_a IN ({ids}) OR txn_b IN ({ids})", ids)}
    # A pair's two labels belong to its link, not to a payment: they come back together or not at all.
    ends = sorted({end for link in links.values() if link["link_type"] == LINK_TYPE for end in _ends(link)})
    pair_labels = {a["transaction_id"]: a for a in _select(
        conn, f"SELECT * FROM annotations WHERE source = '{PAIR_SOURCE}' AND transaction_id IN ({{ids}})", ends)}
    members = _select(conn, "SELECT * FROM transaction_group_members WHERE transaction_id IN ({ids})", ids)
    tagged = sorted({p for m in members for p in parse_string_list(m["people"])})
    return {
        "statement": statement,
        "account": dict(account) if account else None,
        "accounts_then": [r[0] for r in conn.execute("SELECT id FROM accounts")],
        "layouts": [r[0] for r in conn.execute(
            "SELECT signature FROM import_layouts WHERE account_id = ?", (statement["account_id"],))],
        "transactions": transactions,
        "annotations": [
            a for a in _select(conn, "SELECT * FROM annotations WHERE transaction_id IN ({ids})", ids)
            if a["transaction_id"] not in pair_labels
        ],
        "links": [
            {"link": link, "labels": [pair_labels[end] for end in _ends(link) if end in pair_labels]
             if link["link_type"] == LINK_TYPE else []}
            for link in links.values()
        ],
        "unpaired": list({(r["txn_a"], r["txn_b"]): r for r in _select(
            conn, "SELECT * FROM transfer_unpaired WHERE txn_a IN ({ids}) OR txn_b IN ({ids})", ids)}.values()),
        "members": members,
        "people": {p["id"]: p["name"] for p in _select(conn, "SELECT id, name FROM people WHERE id IN ({ids})", tagged)},
        "embeddings": _capture_embeddings(conn, ids),
        "twins": _twins(conn, statement),
    }


def _ends(link: dict) -> tuple[str, str]:
    return link["txn_a"], link["txn_b"]


def _capture_embeddings(conn: sqlite3.Connection, ids: list[str]) -> list[dict]:
    try:
        vectors = {r["transaction_id"]: r["embedding"] for r in _select(
            conn, "SELECT transaction_id, embedding FROM vec_items WHERE transaction_id IN ({ids})", ids)}
    except sqlite3.OperationalError:
        return []  # sqlite-vec is not loaded: there are no vectors to keep
    return [
        {"meta": meta, "vector": base64.b64encode(vectors[meta["transaction_id"]]).decode()}
        for meta in _select(conn, "SELECT * FROM embedding_meta WHERE transaction_id IN ({ids})", ids)
        if meta["transaction_id"] in vectors
    ]


def _duplicates(conn: sqlite3.Connection, statement_id: str, account_id: str | None) -> list[tuple[str, str]]:
    """The statement's payments that other statements of the account hold too. Read with
    the statement outside the account, or it would match itself."""
    if account_id is None:
        return []
    conn.execute("UPDATE statements SET account_id = NULL WHERE id = ?", (statement_id,))
    found = payments_account_already_has(conn, statement_id, account_id)
    conn.execute("UPDATE statements SET account_id = ? WHERE id = ?", (account_id, statement_id))
    return found


def _twins(conn: sqlite3.Connection, statement: dict) -> list[list[str]]:
    """Payments the account already held twice before the delete (a ledger older than
    the overlap check can): they come back as they were, not as duplicates."""
    return [list(pair) for pair in _duplicates(conn, statement["id"], statement["account_id"])]


def _pair_what_is_left(conn: sqlite3.Connection) -> list[dict]:
    """With these payments gone, a pair that was ambiguous can be unambiguous. Pair, and
    say what each side was before, so putting the statement back can take it back."""
    candidates = sorted({end for debit, credit, _ in candidate_pairs(conn) for end in (debit, credit)})
    before = _snapshot(conn, candidates)
    return [
        {"ids": [debit, credit], "before": [before[debit], before[credit]]}
        for debit, credit in pair_transfers_locked(conn)
    ]


# --- look -----------------------------------------------------------------------------


def purge_expired(conn: sqlite3.Connection) -> int:
    """Drop what has been in the bin too long, and what the change log says about it.
    Caller commits."""
    from finance_copilot.changes.store import forget_transactions

    expired = conn.execute(f"SELECT contents FROM statement_bin WHERE NOT ({_KEPT})").fetchall()
    purged = conn.execute(f"DELETE FROM statement_bin WHERE NOT ({_KEPT})").rowcount
    forget_transactions(conn, [t["id"] for row in expired for t in json.loads(row[0])["transactions"]])
    return purged


def list_bin(conn: sqlite3.Connection) -> list[dict]:
    """What can be put back, the latest delete first. Times are UTC."""
    return [dict(r) for r in conn.execute(
        "SELECT statement_id, account_label, span, payments, deleted_at, "
        f"datetime(deleted_at, '+{KEEP_DAYS} days') AS kept_until "
        f"FROM statement_bin WHERE {_KEPT} ORDER BY deleted_at DESC, rowid DESC"
    )]


# --- put back -------------------------------------------------------------------------


def put_back(conn: sqlite3.Connection, statement_id: str) -> dict:
    """Return a statement from the bin to the ledger. Raises BinError or MonthConflict,
    and then nothing may be kept: the caller holds the write lock and rolls back on an
    error, commits otherwise."""
    from finance_copilot.changes.store import link_later

    row = conn.execute(
        f"SELECT contents FROM statement_bin WHERE statement_id = ? AND {_KEPT}", (statement_id,)
    ).fetchone()
    if row is None:
        raise BinError("not_in_bin", "That statement isn't in the bin any more.")
    contents = json.loads(row["contents"])
    statement, ids = contents["statement"], [t["id"] for t in contents["transactions"]]
    _refuse_if_added_again(conn, statement)
    refuse_closed(conn, _months_touched(conn, contents), action="put this statement back")

    account_id = _account_for(conn, contents)
    _insert(conn, "statements", {**statement, "account_id": account_id})
    for transaction in contents["transactions"]:
        _insert(conn, "transactions", transaction)
    for annotation in contents["annotations"]:
        written = with_current_category(conn, annotation)
        _insert(conn, "annotations", written)
        link_later(conn, "annotations", {"transaction_id": annotation["transaction_id"]}, annotation, written)
    for pair in contents["unpaired"]:
        conn.execute(
            "INSERT OR IGNORE INTO transfer_unpaired (txn_a, txn_b, created_at) VALUES (?, ?, ?)",
            (pair["txn_a"], pair["txn_b"], pair["created_at"]),
        )
    groups_missing = _restore_members(conn, contents)
    _restore_embeddings(conn, contents["embeddings"])
    _take_back_pairs(conn, contents["pairs_made"])
    unmade = [item["link"] for item in contents["links"] if not _restore_link(conn, item, statement_id)]

    twins = {duplicate for duplicate, _ in contents["twins"]}
    duplicates = [d for d in _duplicates(conn, statement_id, account_id) if d[0] not in twins]
    if ids and len(duplicates) == len(ids):
        raise BinError(
            "nothing_new",
            f"Every transaction of this statement is already in {account_labels(conn)[account_id]}, "
            "from a file added since. Delete that statement first to put this one back.",
        )
    if duplicates:
        merge_duplicate_payments(conn, duplicates)
        delete_payments(conn, [duplicate for duplicate, _ in duplicates])
        conn.execute(
            "UPDATE statements SET rows_added = MAX(COALESCE(rows_added, 0) - ?, 0) WHERE id = ?",
            (len(duplicates), statement_id),
        )
    pair_transfers_locked(conn)
    # Pairing above may have made a pair again that could not be put back as it was.
    not_paired = [
        end for link in unmade for end in _ends(link)
        if end in ids and _exists(conn, "transactions", end) and not _paired(conn, end, link)
    ]
    conn.execute("DELETE FROM statement_bin WHERE statement_id = ?", (statement_id,))
    return {
        "payments": len(ids) - len(duplicates),
        "already_there": len(duplicates),
        "groups_missing": groups_missing,
        "was_waiting_to_sort": contents["was_waiting_to_sort"],
        "not_paired": not_paired,
    }


def _refuse_if_added_again(conn: sqlite3.Connection, statement: dict) -> None:
    if conn.execute(
        "SELECT 1 FROM statements WHERE id = ? OR file_sha256 = ?", (statement["id"], statement["file_sha256"])
    ).fetchone():
        raise BinError(
            "already_added",
            "This statement was added again after it was deleted. Delete that copy first to put this one back.",
        )


def _months_touched(conn: sqlite3.Connection, contents: dict) -> set[str]:
    """The months whose figures putting back can change: its own payments', and those of
    the payments its links net against."""
    others = sorted({end for item in contents["links"] for end in _ends(item["link"])})
    return {t["txn_date"][:7] for t in contents["transactions"]} | {
        r["month"] for r in _select(
            conn, "SELECT DISTINCT substr(txn_date, 1, 7) AS month FROM transactions WHERE id IN ({ids})", others)
    }


def _account_for(conn: sqlite3.Connection, contents: dict) -> str | None:
    """The statement's own account. When it went with its last statement: the one its
    number has been given since (a re-added file starts one), else the same account again."""
    account = contents["account"]
    if account is None or _exists(conn, "accounts", account["id"]):
        return account["id"] if account else None
    if account["account_ref"]:
        same = accounts_with_number(conn, account["bank_name"], account["account_ref"])
    else:
        same = conn.execute(
            "SELECT id FROM accounts WHERE bank_name = ? AND account_ref IS NULL", (account["bank_name"],)
        ).fetchall()
    since = [a["id"] for a in same if a["id"] not in contents["accounts_then"]]
    if len(since) == 1:
        conn.execute("UPDATE accounts SET name = COALESCE(name, ?) WHERE id = ?", (account["name"], since[0]))
        return since[0]
    _insert(conn, "accounts", account)
    for signature in contents["layouts"]:
        conn.execute(
            "UPDATE import_layouts SET account_id = ? WHERE signature = ? AND account_id IS NULL",
            (account["id"], signature),
        )
    return account["id"]


def _restore_members(conn: sqlite3.Connection, contents: dict) -> int:
    """Group memberships, for the groups that still exist. Returns how many had none; those
    come back when the change that removed their group is undone. A person deleted since
    is tagged by name, as deleting a person does."""
    from finance_copilot.changes.store import Entry, give_to_removal

    missing = 0
    for member in contents["members"]:
        tags = [
            contents["people"][tag] if tag in contents["people"] and not _exists(conn, "people", tag) else tag
            for tag in parse_string_list(member["people"])
        ]
        if tags != parse_string_list(member["people"]):
            member = {**member, "people": dump_string_list(list(dict.fromkeys(tags)))}
        if not _exists(conn, "transaction_groups", member["group_id"]):
            missing += 1
            key = {"group_id": member["group_id"], "transaction_id": member["transaction_id"]}
            give_to_removal(conn, "transaction_groups", member["group_id"],
                            Entry("transaction_group_members", key, member, None))
            continue
        _insert(conn, "transaction_group_members", member)
    return missing


def _restore_embeddings(conn: sqlite3.Connection, embeddings: Iterable[dict]) -> None:
    """Vectors that still fit the vector table. After a switch to a model of another size
    they mean nothing: the payments then wait for the next update of matching."""
    for item in embeddings:
        try:
            conn.execute(
                "INSERT INTO vec_items (transaction_id, embedding) VALUES (?, ?)",
                (item["meta"]["transaction_id"], base64.b64decode(item["vector"])),
            )
        except sqlite3.OperationalError:
            return
        _insert(conn, "embedding_meta", item["meta"])


def _take_back_pairs(conn: sqlite3.Connection, pairs: list[dict]) -> None:
    """Undo the pairs the delete made possible, where they still stand as it left them."""
    from finance_copilot.changes.store import link_later

    closed = closed_months(conn)
    for pair in pairs:
        ids = pair["ids"]
        now = _snapshot(conn, ids)
        if len(now) < 2 or any(
            state["link"] is None or set(_ends(state["link"])) != set(ids)
            or state["annotation"] is None or state["annotation"]["source"] != PAIR_SOURCE
            for state in now.values()
        ) or closed & {r["month"] for r in _select(
            conn, "SELECT substr(txn_date, 1, 7) AS month FROM transactions WHERE id IN ({ids})", ids)}:
            continue
        unpair(conn, ids[0], remember=False)
        for transaction_id, before in zip(ids, pair["before"], strict=True):
            label = before["annotation"]
            written = None if label is None else with_current_category(conn, label)
            _write_annotation(conn, transaction_id, written)
            if label is not None:
                link_later(conn, "annotations", {"transaction_id": transaction_id}, label, written)
            conn.execute(
                "UPDATE transactions SET review_snoozed_at = ? WHERE id = ?", (before["snoozed_at"], transaction_id)
            )


def _paired(conn: sqlite3.Connection, transaction_id: str, link: dict) -> bool:
    now = transfer_link(conn, transaction_id)
    return now is not None and set(_ends(now)) == set(_ends(link))


def _restore_link(conn: sqlite3.Connection, item: dict, statement_id: str) -> bool:
    """Put a link back, with both labels when it is a transfer pair, if the payment on
    the other side is there and free. If it is in the bin, the link waits with it. False
    for a transfer pair that is not coming back."""
    from finance_copilot.changes.store import link_later

    link = item["link"]
    absent = [end for end in _ends(link) if not _exists(conn, "transactions", end)]
    if absent:
        return _hand_over(conn, item, absent[0], statement_id) or link["link_type"] != LINK_TYPE
    if link["link_type"] == LINK_TYPE:
        if any(not _free_to_pair(conn, end) for end in _ends(link)) or _in_one_account(conn, _ends(link)):
            return False
        for label in item["labels"]:
            own = conn.execute(
                "SELECT source FROM annotations WHERE transaction_id = ?", (label["transaction_id"],)
            ).fetchone()
            if own is not None and own["source"] in USER_LABEL_SOURCES:
                continue  # sorted as Self Transfers by the user since: their word on it stays
            _write_annotation(conn, label["transaction_id"], None)
            written = with_current_category(conn, label)
            _insert(conn, "annotations", written)
            link_later(conn, "annotations", {"transaction_id": label["transaction_id"]}, label, written)
            conn.execute("UPDATE transactions SET review_snoozed_at = NULL WHERE id = ?", (label["transaction_id"],))
    _insert(conn, "transaction_links", link)
    return True


def _free_to_pair(conn: sqlite3.Connection, transaction_id: str) -> bool:
    if transfer_link(conn, transaction_id) is not None:
        return False
    label = conn.execute(
        "SELECT source, category FROM annotations WHERE transaction_id = ?", (transaction_id,)
    ).fetchone()
    return label is None or label["source"] not in USER_LABEL_SOURCES or label["category"] == SELF_CATEGORY


def _in_one_account(conn: sqlite3.Connection, ids: tuple[str, str]) -> bool:
    accounts = _select(
        conn, "SELECT DISTINCT s.account_id FROM transactions t JOIN statements s ON s.id = t.statement_id "
        "WHERE t.id IN ({ids})", list(ids))
    return len(accounts) == 1


def _hand_over(conn: sqlite3.Connection, item: dict, absent: str, statement_id: str) -> bool:
    """Leave the link with the binned statement that holds its other side. False when none does."""
    for row in conn.execute(
        "SELECT statement_id, contents FROM statement_bin WHERE statement_id != ?", (statement_id,)
    ).fetchall():
        contents = json.loads(row["contents"])
        if any(t["id"] == absent for t in contents["transactions"]):
            contents["links"].append(item)
            conn.execute(
                "UPDATE statement_bin SET contents = ? WHERE statement_id = ?",
                (json.dumps(contents), row["statement_id"]),
            )
            return True
    return False
