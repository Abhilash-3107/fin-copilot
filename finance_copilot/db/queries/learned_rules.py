"""Learned merchant memory - a deterministic annotation stage derived from the
user's own verified labels.

When the user has said what a counterparty (by indexed transactions.counterparty_key)
is, we label its other transactions deterministically, with no embedding call and no
LLM - the recurring, single-purpose bulk of a statement (SWIGGY, LICIOUS, SUNRISEC,
...). One answer is enough while every answer agrees. Once two disagree, the payee
needs learned_rule_min_support labels at learned_rule_purity, and until then its
payments are asked about (annotate.gate_fact_categories). A payment app's or bank's own
name (PAYTM) stands for every shop behind it, so it always needs that many. An agreed
answer also beats a built-in rule, for payments that draw the same built-in result.

Design (on-demand, not materialized):
  - Rules are *computed* from the annotations table on lookup, not stored. The
    counterparty_key index (migration 017) makes this an indexed lookup, the same
    shape the counterparty prior already pays for. Benefits: single source of
    truth (no staleness), automatic demotion (a disagreement raises the bar on the
    next lookup), and - critically - the eval harness and production share one
    code path because `before_txn_date` makes the computation causal.
  - Promotion is gated on *human-verified* labels only (manual/imported). Machine
    sources (rule/rag_*/llm/learned_rule) are excluded so a recurring machine
    mislabel can never bootstrap itself into a deterministic rule (the same
    anti-feedback-loop principle as annotate._TRUSTED_SOURCES).
  - Personal counterparties are handled by the stage-1 person rule and never
    reach here in practice. A mixed-purpose name the person rule doesn't catch
    (a split-expense contact) is remembered until its first disagreement.
"""
from __future__ import annotations

import sqlite3
from collections import Counter
from dataclasses import dataclass, replace
from functools import lru_cache

from finance_copilot.config import settings
from finance_copilot.db.queries.common import NO_ANSWER, TEACHES_SQL, parse_string_list
from finance_copilot.models.annotation import AnnotationCreate
from finance_copilot.pipeline.merchant_catalog import only_a_payment_app
from finance_copilot.pipeline.rules import REFUND_CONFIDENCE, RULE_CONFIDENCE, apply_rules
from finance_copilot.pipeline.sources import VERIFIED_SOURCES

_SOURCES = sorted(VERIFIED_SOURCES)


def is_suppressed(conn: sqlite3.Connection, counterparty_key: str, direction: str) -> bool:
    """Whether the user dismissed the learned rule for this payee and direction."""
    return conn.execute(
        "SELECT 1 FROM learned_rule_suppressions WHERE counterparty_key = ? AND direction = ?",
        (counterparty_key, direction),
    ).fetchone() is not None


def suppress_learned_rule(conn: sqlite3.Connection, counterparty_key: str, direction: str) -> None:
    """Dismiss one learned rule (idempotent). Sticky: re-verifying the payee does
    not clear it; restore_learned_rule does."""
    conn.execute(
        "INSERT OR IGNORE INTO learned_rule_suppressions (counterparty_key, direction) VALUES (?, ?)",
        (counterparty_key, direction),
    )


def restore_learned_rule(conn: sqlite3.Connection, counterparty_key: str, direction: str) -> bool:
    """Undo a dismissal; True if one existed."""
    return conn.execute(
        "DELETE FROM learned_rule_suppressions WHERE counterparty_key = ? AND direction = ?",
        (counterparty_key, direction),
    ).rowcount > 0


@dataclass(frozen=True)
class LabelStats:
    """How consistently the user labels one payee in one direction."""
    category: str   # modal category
    support: int    # verified labels in the modal category
    total: int      # verified labels in any category
    purity: float   # support / total


def label_stats(rows: list[dict]) -> LabelStats | None:
    """Stats over verified label rows ({"category": ...}); None when there are none.
    The one definition of "how consistent is the user about this payee", shared
    by learned-rule promotion and the RAG conflict guard."""
    if not rows:
        return None
    category, support = Counter(r["category"] for r in rows).most_common(1)[0]
    return LabelStats(category, support, len(rows), support / len(rows))


def verified_labels(
    conn: sqlite3.Connection,
    counterparty_key: str,
    direction: str,
    *,
    before_txn_date: str | None,
    exclude_transaction_id: str | None = None,
) -> list[dict]:
    """Human-verified labels for one payee and direction, without the ones that
    teach nothing (TEACHES_SQL).

    before_txn_date makes it causal: only labels dated strictly before it, as a
    transaction being annotated (or replayed in the eval) would have seen. Same-
    day labels are invisible, since intra-day order is unknown. None means every
    label that exists now: re-evaluating stored labels and the Settings listing.
    """
    return [
        dict(r) for r in conn.execute(
            f"""
            SELECT a.category, a.subcategory, a.merchant, a.tags, a.annotated_at,
                   t.id, t.raw_description, t.upi_meta, t.amount, t.debit_credit
            FROM annotations a
            JOIN transactions t ON t.id = a.transaction_id
            WHERE t.counterparty_key = ? AND t.debit_credit = ? AND (? IS NULL OR t.txn_date < ?)
              AND a.source IN ({",".join("?" * len(_SOURCES))}) AND {TEACHES_SQL}
              AND t.id IS NOT ?
            """,
            (counterparty_key, direction, before_txn_date, before_txn_date, *_SOURCES, exclude_transaction_id),
        )
    ]


@dataclass
class LearnedRule:
    counterparty_key: str
    # 'debit' / 'credit': a rule is per payee *and* direction. Payments to a
    # merchant and refunds from it are different questions (Health vs Refund).
    direction: str
    category: str
    subcategory: str | None
    merchant: str | None
    tags: list[str]
    support: int          # verified labels agreeing on `category`
    total: int            # verified labels for this payee and direction
    purity: float         # support / total
    # Which of the payee's payments it holds for: those the built-in rules take for this
    # ("Food & Dining › Restaurants"). None: those they know nothing about.
    only_for: str | None = None


def _promote(counterparty_key: str, direction: str, rows: list[dict]) -> LearnedRule | None:
    """Whether one payee's verified rows make a rule: any number that all agree on
    the category, or, once they have disagreed (and always for a payment app's own name),
    support and purity over the bar.

    The single source of truth for "is this an established rule": the per-key
    lookup and the bulk listing both route through here.
    """
    stats = label_stats(rows)
    if stats is None:
        return None
    enough = stats.support == stats.total and not only_a_payment_app(counterparty_key)
    if not enough and (stats.support < settings.learned_rule_min_support or stats.purity < settings.learned_rule_purity):
        return None
    # The most recent verified label of the winning category carries the
    # user's current subcategory/merchant/tags for that payee.
    rep = max((r for r in rows if r["category"] == stats.category), key=lambda r: r["annotated_at"] or "")
    return LearnedRule(
        counterparty_key=counterparty_key,
        direction=direction,
        category=stats.category,
        subcategory=rep["subcategory"],
        merchant=rep["merchant"],
        tags=parse_string_list(rep["tags"]),
        support=stats.support,
        total=stats.total,
        purity=round(stats.purity, 4),
    )


@lru_cache(maxsize=20_000)
def _drawn(raw_description: str, upi_meta: str | None, amount: float, debit_credit: str) -> AnnotationCreate | None:
    return apply_rules({
        "id": "", "raw_description": raw_description, "upi_meta": upi_meta, "amount": amount,
        "debit_credit": debit_credit})


def _built_in(txn: dict) -> AnnotationCreate | None:
    """What the built-in rules say about it. Remembered, because one answer asks this of
    every payment of the payee, for each that waits. Not to be changed by the caller."""
    return _drawn(txn["raw_description"], txn["upi_meta"], txn["amount"], txn["debit_credit"])


def _kind(built_in: AnnotationCreate | None) -> tuple[str, str | None] | None:
    """Which kind of the payee's payments this is. A refund line is money in like the
    payee's other, so an answer about either is about both."""
    if built_in is None or built_in.confidence == REFUND_CONFIDENCE:
        return None
    return built_in.category, built_in.subcategory


def _about(rows: list[dict], txn: dict) -> list[dict]:
    """The rows that speak for this transaction: those the built-in rules give the same
    result, or none. One payee can take small orders and large bills (Zomato), or sell
    goods and films (Amazon), and an answer is about its own kind."""
    kind = _kind(_built_in(txn))
    return [r for r in rows if _kind(_built_in(r)) == kind]


def answers_about(conn: sqlite3.Connection, txn: dict) -> list[dict]:
    """The user's answers known now that speak for this transaction."""
    return _about(verified_labels(
        conn, txn["counterparty_key"], txn["debit_credit"], before_txn_date=None, exclude_transaction_id=txn["id"],
    ), txn)


def _over_built_in(rule: LearnedRule | None, built_in: AnnotationCreate | None) -> LearnedRule | None:
    """The rule as it holds for payments with this built-in result: a certain built-in
    rule stands unless the answers all agree."""
    if rule is None:
        return None
    if built_in is not None and built_in.confidence >= RULE_CONFIDENCE and rule.support < rule.total:
        return None
    kind = _kind(built_in)
    return replace(rule, only_for=" › ".join(filter(None, kind))) if kind else rule


def lookup_learned_rule(
    conn: sqlite3.Connection,
    counterparty_key: str,
    direction: str,
    *,
    before_txn_date: str | None,
    exclude_transaction_id: str | None = None,
    txn: dict | None = None,
) -> LearnedRule | None:
    """The established rule (see _promote) for a payee and direction, or None, over
    labels dated before before_txn_date (see verified_labels). A user dismissal
    overrides it. With `txn`, the rule that decides that transaction, unless the user's
    own rule or People come first: over the answers about its kind (_about), and None when
    they disagree and a certain built-in rule stands (_over_built_in).
    """
    if is_suppressed(conn, counterparty_key, direction):
        return None
    rows = verified_labels(
        conn, counterparty_key, direction,
        before_txn_date=before_txn_date, exclude_transaction_id=exclude_transaction_id,
    )
    if txn is None:
        return _promote(counterparty_key, direction, rows)
    return _over_built_in(_promote(counterparty_key, direction, _about(rows, txn)), _built_in(txn))


def would_teach(
    conn: sqlite3.Connection, transaction_id: str, category: str, subcategory: str | None = None
) -> bool:
    """Whether answering this transaction with this category means its payee is remembered
    for it: the payee's later payments of this kind (_about) go there without asking.

    False for a payment with no payee key, a category nobody would teach, a payee the
    user told us to forget, an answer the payee's other answers dispute, a first or second
    answer for a payment app's own name, a payment that the user's own rule or People
    settle first. True also when the payee is already remembered that way.

    It speaks only of payments like this one: what the built-in rules take for something
    else (_about) is another question, so True does not mean all the payee's payments.

    It speaks of one answer that teaches. An assistant's change over several payees
    teaches nothing (write_common.bulk_guard): a caller with one must check that itself.
    """
    from finance_copilot.pipeline.annotate import settled_before_learning

    row = conn.execute("SELECT * FROM transactions WHERE id = ?", (transaction_id,)).fetchone()
    if row is None or row["counterparty_key"] is None or not settings.learned_rule_enabled:
        return False
    if category.lower() in NO_ANSWER or (subcategory or "").lower() in NO_ANSWER:
        return False
    txn = dict(row)
    key, direction = txn["counterparty_key"], txn["debit_credit"]
    if is_suppressed(conn, key, direction) or settled_before_learning(conn, txn):
        return False
    others = verified_labels(conn, key, direction, before_txn_date=None, exclude_transaction_id=transaction_id)
    answer = {"category": category, "subcategory": subcategory, "merchant": None, "tags": None, "annotated_at": None}
    rule = _over_built_in(_promote(key, direction, [*_about(others, txn), answer]), _built_in(txn))
    return rule is not None and rule.category == category


def list_learned_rules(conn: sqlite3.Connection) -> list[LearnedRule]:
    """All currently established rules (for the transparency endpoint), over every label
    that exists today: one per payee, direction and built-in result (only_for), decided
    as lookup_learned_rule does for a payment of that kind."""
    rows = conn.execute(
        f"""
        SELECT t.counterparty_key, t.id, t.raw_description, t.upi_meta, t.amount, t.debit_credit,
               a.category, a.subcategory, a.merchant, a.tags, a.annotated_at
        FROM annotations a
        JOIN transactions t ON t.id = a.transaction_id
        WHERE t.counterparty_key IS NOT NULL
          AND a.source IN ({",".join("?" * len(_SOURCES))}) AND {TEACHES_SQL}
        """,
        _SOURCES,
    ).fetchall()
    suppressed = {
        (r[0], r[1]) for r in conn.execute("SELECT counterparty_key, direction FROM learned_rule_suppressions")
    }
    groups: dict[tuple, tuple[AnnotationCreate | None, list[dict]]] = {}
    for r in map(dict, rows):
        payee = r["counterparty_key"], r["debit_credit"]
        if payee not in suppressed:
            built_in = _built_in(r)
            groups.setdefault((*payee, _kind(built_in)), (built_in, []))[1].append(r)
    out = [
        rule for (key, direction, _), (built_in, g) in groups.items()
        if (rule := _over_built_in(_promote(key, direction, g), built_in)) is not None
    ]
    out.sort(key=lambda r: (-r.support, r.counterparty_key, r.direction, r.only_for or ""))
    return out
