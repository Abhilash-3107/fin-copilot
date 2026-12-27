"""The questions under an answer, as the screen gets them.

Nothing about the answers is stored: the block holds transaction ids, and each time it is
read the ledger says which still wait, so an answer given in Check, or an undo, shows too.
This is for the screen only, so amounts are not hidden.
"""
from __future__ import annotations

import json
import re
import sqlite3
from collections import Counter

from finance_copilot.db.queries.annotations import review_items, waiting_ids
from finance_copilot.db.queries.app_settings import get_confidence_threshold
from finance_copilot.db.queries.common import TRANSFERS_CATEGORY, is_unknown
from finance_copilot.db.queries.payee import PayeeGroups, name_groups, payee_groups
from finance_copilot.db.queries.transfers import SELF_CATEGORY, SELF_SUBCATEGORY
from finance_copilot.parsers.description import parse_description
from finance_copilot.parsers.payee import BUSINESS, PERSON
from finance_copilot.pipeline.merchant_catalog import CATEGORY_DIRECTIONS, SPENDING
from finance_copilot.pipeline.review_queue import group_review_queue
from finance_copilot.pipeline.rules import apply_rules
from finance_copilot.pipeline.sources import VERIFIED_SOURCES
from finance_copilot.pipeline.suggestions import attach_suggestions

MAX_OPTIONS = 4
# Labels that are only common say little: a payee nothing speaks for is given this many.
_MAX_FILLER = 2
_PEER = (TRANSFERS_CATEGORY, "Peer Transfer")
# A guess at least this sure is settled, and counts towards what a payee and other payees
# are filed under. It is the lowest bar Settings offers.
_SETTLED = 0.7
# Moving one's own money is not what a payee is usually paid for.
_NOT_FILLER = frozenset({SELF_SUBCATEGORY, "ATM Withdrawal"})
_PHONE_HANDLE = re.compile(r"\+?\d{10,12}(-\d+)?(@\S+)?")


def block_of(messages: list[dict], block_id: str) -> dict | None:
    """The questions block of that id among a conversation's stored messages."""
    for message in messages:
        for block in json.loads(message["shown_json"] or "{}").get("blocks", []):
            if block["kind"] == "questions" and block["id"] == block_id:
                return block
    return None


def _categories(conn: sqlite3.Connection) -> set[tuple[str, str | None]]:
    """Every label the categories hold now."""
    found: set[tuple[str, str | None]] = set()
    for top, below in conn.execute(
        "SELECT p.name, c.name FROM categories p LEFT JOIN categories c ON c.parent_id = p.id "
        "WHERE p.parent_id IS NULL",
    ):
        found |= {(top, None), (top, below)}
    return found


def _settled(
    conn: sqlite3.Connection, payees: PayeeGroups,
) -> tuple[dict[tuple[str, str], Counter], dict[str, list[tuple[str, str | None]]]]:
    """What the settled payments say: by (payee key, direction) how often each label was
    given, and by direction the labels for filler, those the most different payees carry
    first."""
    sources = sorted(VERIFIED_SOURCES)
    own: dict[tuple[str, str], Counter] = {}
    carried: dict[str, dict[tuple[str, str | None], set[str]]] = {}
    for row in conn.execute(
        "SELECT t.id, t.debit_credit, a.category, a.subcategory FROM annotations a "
        "JOIN transactions t ON t.id = a.transaction_id "
        f"WHERE a.source IN ({','.join('?' * len(sources))}) OR a.confidence >= ? ORDER BY t.txn_date DESC, t.id",
        (*sources, _SETTLED),
    ):
        label = (row["category"], row["subcategory"] or None)
        if is_unknown(*label):
            continue
        way, key = row["debit_credit"], payees.keys.get(row["id"])
        if key:
            own.setdefault((key, way), Counter())[label] += 1
        if label[0] != SELF_CATEGORY and label[1] not in _NOT_FILLER and label != _PEER:
            carried.setdefault(way, {}).setdefault(label, set()).add(key or row["id"])
    return own, {
        way: sorted(found, key=lambda label: (-len(found[label]), label[0], label[1] or ""))
        for way, found in carried.items()}


def _catalogue(item: dict) -> tuple[tuple[str, str | None] | None, bool]:
    """(what the built-in rules say this payment was, whether they know the payee). Money
    in from a merchant they know as spending is a refund."""
    txn = {**item, "id": item["transaction_id"]}
    said = apply_rules(txn)
    if said:
        return (said.category, said.subcategory), True
    if item["debit_credit"] == "credit" and (spent := apply_rules({**txn, "debit_credit": "debit"})):
        refunds = "credit" not in CATEGORY_DIRECTIONS.get(spent.category, SPENDING)
        return ("Income", "Refund") if refunds else None, True
    return None, False


def _kind(item: dict) -> str:
    """The payee's kind as the review queue has it, but that a phone number's digits do
    not make a business of the handle."""
    name = parse_description(item["raw_description"]).counterparty
    if item["payee_kind"] == BUSINESS and name and _PHONE_HANDLE.fullmatch(name):
        return "unknown"
    return item["payee_kind"]


def _options(
    members: list[dict], history: Counter, common: list[tuple[str, str | None]],
    categories: set[tuple[str, str | None]],
) -> list[dict]:
    """At most four to pick from, what speaks for the payee first: what Check would suggest
    (each item's best before any item's second; one that pairs two payments is not a pick,
    as saving its label pairs nothing), the payee's own settled labels, and the built-in
    rules. Only when all of these are silent, what most payees are filed under.

    A transfer to a peer is offered too for a UPI payee that is no business and no known
    merchant: after what speaks for them, before the filler for a person and after it for
    anyone else."""
    def offerable(labels) -> list[tuple[str, str | None]]:
        return [x for x in dict.fromkeys(labels) if x in categories and not is_unknown(*x)]

    offered = [[s for s in item["suggestions"] if "pair_with" not in s] for item in members]
    suggested = [
        (one[rank]["category"], one[rank]["subcategory"])
        for rank in range(max(map(len, offered), default=0)) for one in offered if rank < len(one)]
    ruled = [_catalogue(item) for item in members]
    spoken = offerable([
        *suggested, *(label for label, _ in history.most_common()), *(label for label, _ in ruled if label)])
    labels = spoken or offerable(common)[:_MAX_FILLER]

    first, kind = members[0], _kind(members[0])
    peer = (
        _PEER in categories and _PEER not in spoken and kind != BUSINESS and not any(known for _, known in ruled)
        and first["counterparty_key"] and parse_description(first["raw_description"]).is_upi)
    if peer:
        if kind == PERSON and not spoken:
            labels = [_PEER, *labels]
        else:
            labels = [*labels[:MAX_OPTIONS - 1], _PEER]
    return [{"category": category, "subcategory": subcategory} for category, subcategory in labels[:MAX_OPTIONS]]


def questions(conn: sqlite3.Connection, transaction_ids: list[str]) -> dict:
    """{total, groups}: a group for each payee and direction, in the order first asked."""
    items = review_items(conn, transaction_ids)
    waiting = waiting_ids(conn, get_confidence_threshold(conn), transaction_ids)
    payees = payee_groups(conn)
    grouped = group_review_queue(items, payees.keys)
    name_groups(conn, grouped, payees)
    place = {tid: n for n, tid in enumerate(transaction_ids)}
    groups: dict[str, list[dict]] = {}
    for item in grouped:
        groups.setdefault(item["group_key"], []).append(item)

    found = []
    for members in sorted(groups.values(), key=lambda g: min(place[i["transaction_id"]] for i in g)):
        listed = [i for i in members if i["transaction_id"] in waiting]
        answered = None
        if not listed:
            # One in a closed month with no category cannot be asked about, nor was answered.
            listed = [i for i in members if not is_unknown(i["category"], i["subcategory"])]
            if not listed:
                continue
            (category, subcategory), _ = Counter((i["category"], i["subcategory"]) for i in listed).most_common(1)[0]
            answered = {"category": category, "subcategory": subcategory}
        found.append((listed, answered))

    attach_suggestions(conn, [item for listed, _ in found for item in listed])
    (own, common), categories = _settled(conn, payees), _categories(conn)
    # Those that can be accounted for: waiting or answered, listed or not.
    total = sum(i["transaction_id"] in waiting or not is_unknown(i["category"], i["subcategory"]) for i in items)
    return {"total": total, "groups": [
        {
            "key": listed[0]["group_key"],
            "name": listed[0]["payee_all"] or listed[0]["payee"],
            "direction": listed[0]["debit_credit"],
            "answered": answered,
            "transactions": [
                {"id": i["transaction_id"], "date": i["txn_date"], "amount": i["amount"], "note": i["note"]}
                for i in listed],
            "options": _options(
                listed, own.get((payees.keys.get(listed[0]["transaction_id"]), listed[0]["debit_credit"]), Counter()),
                common.get(listed[0]["debit_credit"], []), categories),
        }
        for listed, answered in found]}
