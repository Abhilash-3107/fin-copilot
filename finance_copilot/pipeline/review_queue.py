"""Shape the review queue as questions, not rows."""
from __future__ import annotations

import math

from finance_copilot.parsers.description import parse_description
from finance_copilot.parsers.payee import classify_payee


def _impact(item: dict) -> float:
    """Uncertainty x size: a wrong label on a large payment costs more."""
    return (1.0 - item["confidence"]) * math.log1p(abs(item["amount"]))


def group_review_queue(items: list[dict], payees: dict[str, str] | None = None) -> list[dict]:
    """Group queued items by payee and direction (payments and refunds to one
    payee are different questions), adjacent and oldest first within a group.
    `payees` is each transaction's key (db.queries.payee.payee_groups), matched
    exactly; without one an item goes by its counterparty_key, else by itself.

    Groups rank by their largest item's impact plus ln(group size): a payee
    seen many times rises, but never above a single large unknown just by
    count. Adds group_key, group_size and payee_kind to every item; the name
    to show (item["payee"]) is added by db.queries.payee.with_payee, because it
    depends on what the user has renamed.
    """
    groups: dict[str, list[dict]] = {}
    for item in items:
        payee_key = (payees or {}).get(item["transaction_id"]) or item["counterparty_key"]
        key = f"{payee_key}|{item['debit_credit']}" if payee_key else f"txn:{item['transaction_id']}"
        groups.setdefault(key, []).append(item)

    ordered: list[dict] = []
    for key, members in sorted(
        groups.items(), key=lambda kv: -(max(map(_impact, kv[1])) + math.log(len(kv[1])))
    ):
        payee = parse_description(members[0]["raw_description"]).counterparty
        kind = classify_payee(payee)
        for item in sorted(members, key=lambda i: (i["txn_date"], i["transaction_id"])):
            ordered.append({**item, "group_key": key, "group_size": len(members), "payee_kind": kind})
    return ordered


def take_whole_groups(items: list[dict], limit: int) -> list[dict]:
    """The first `limit` items of an ordered, grouped queue, extended to the end
    of the group the cut falls in so no payee group is split."""
    if len(items) <= limit:
        return items
    cut = limit
    while cut < len(items) and items[cut]["group_key"] == items[cut - 1]["group_key"]:
        cut += 1
    return items[:cut]
