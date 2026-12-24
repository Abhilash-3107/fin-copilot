"""Suggestions for the review queue: up to three labels per item, each with the
reason it is offered, best first.

Sources, in order of preference:
  1. what the user chose before for this payee (verified labels, with a count),
  2. the item's own machine guess, with a plain reason from its source,
  3. the label of the most similar verified payment, when embeddings exist.
A payment that could be one side of a transfer between the user's own accounts
(pipeline/pairing.py found a candidate it was not sure enough to pair) is offered
first, once per candidate, as a suggestion that pairs the two payments.
Uncategorized is never offered. History and neighbour labels are read in a few
queries for the whole page, never per item, except one vector search per item
that still has room for a suggestion.
"""
from __future__ import annotations

import json
import logging
import re
import sqlite3
from collections import Counter
from datetime import date

from finance_copilot.config import settings
from finance_copilot.db.queries.common import UNCATEGORIZED
from finance_copilot.db.queries.embeddings import find_similar, stored_embeddings
from finance_copilot.db.queries.transfers import SELF_CATEGORY, SELF_SUBCATEGORY
from finance_copilot.parsers.description import parse_description
from finance_copilot.pipeline.annotate import _is_evidence
from finance_copilot.pipeline.pairing import transfer_candidates
from finance_copilot.pipeline.sources import VERIFIED_SOURCES

logger = logging.getLogger(__name__)

MAX_SUGGESTIONS = 3
# At most this many candidate pairs per card, so the usual suggestions keep a place.
MAX_TRANSFER_SUGGESTIONS = 2
_CHUNK = 500
_VERIFIED = sorted(VERIFIED_SOURCES)

Label = tuple[str, str | None]  # (category, subcategory)


def _chunks(values: list[str]):
    for i in range(0, len(values), _CHUNK):
        yield values[i : i + _CHUNK]


def _label(category: str | None, subcategory: str | None) -> Label | None:
    """A real label, or None: no category, or Uncategorized, is not an answer."""
    if not category or category == UNCATEGORIZED:
        return None
    return category, subcategory or None


def _times(n: int) -> str:
    return "once" if n == 1 else f"{n} times"


def _verified_history(conn: sqlite3.Connection, items: list[dict]) -> dict[tuple[str, str], Counter]:
    """{(payee key, direction): Counter of label -> how often the user chose it}."""
    keys = sorted({it["counterparty_key"] for it in items if it["counterparty_key"]})
    wanted = {(it["counterparty_key"], it["debit_credit"]) for it in items if it["counterparty_key"]}
    history: dict[tuple[str, str], Counter] = {}
    for chunk in _chunks(keys):
        rows = conn.execute(
            f"""
            SELECT t.counterparty_key AS key, t.debit_credit AS dc, a.category, a.subcategory, COUNT(*) AS n
            FROM annotations a JOIN transactions t ON t.id = a.transaction_id
            WHERE t.counterparty_key IN ({",".join("?" * len(chunk))})
              AND a.source IN ({",".join("?" * len(_VERIFIED))}) AND a.category != ? AND NOT a.no_teach
            GROUP BY t.counterparty_key, t.debit_credit, a.category, a.subcategory
            """,
            (*chunk, *_VERIFIED, UNCATEGORIZED),
        )
        for row in rows:
            if (row["key"], row["dc"]) in wanted and (label := _label(row["category"], row["subcategory"])):
                history.setdefault((row["key"], row["dc"]), Counter())[label] += row["n"]
    return history


# A model's guess below this sure, or one that says "Unknown", is not "the best match": it is
# a weak guess, and says so.
WEAK_GUESS_BELOW = 0.5


def _is_weak(item: dict) -> bool:
    confidence = item.get("confidence")
    unknown = "Unknown" in (item.get("category"), item.get("subcategory"))
    return unknown or (confidence is not None and confidence < WEAK_GUESS_BELOW)


def _history_reason(times: int, payee: str) -> str:
    return f"You chose this {_times(times)} for {payee}"


def _similar_reason(payee: str) -> str:
    return f"Similar to {payee}, which you categorised this way"


def _guess_reason(item: dict) -> str:
    source = item["source"]
    if source in ("llm", "model", "rag_prompted"):
        if _is_weak(item):
            return "A weak guess"
        # rag_prompted is a model's answer given similar payments as context: still a guess.
        return "Best match for this kind of transaction"
    if source == "rag_direct":
        # The number of payments it copied from is only kept in the dev-mode trace.
        return "Similar to past transactions"
    if source == "learned_rule":
        return "Remembered payee"
    if source == "policy":
        return "Your rule for small payments"
    if source == "user_rule":
        return "Your rule"
    if source == "imported":
        return "Imported label"
    return "Current label"


_WHY_MAX_CHARS = 240
_WHY_SENTENCES = 2
_SAYS_ITSELF = frozenset({"learned_rule"})
_STAGE_WHY = {
    "learned_rule": "You have categorised this payee this way before.",
    "rule": "Matches one of the built-in payee patterns.",
    "user_rule": "Matches a rule you wrote.",
}


# Words that make a model sentence about the machinery, not about the payment.
_PIPELINE_WORDS = re.compile(
    r"\b(confidence|examples?|retrieved|similar\s+transactions?|scores?|rag|llm|model|prompt|"
    r"embeddings?|neighbou?rs?|rs|inr)\b|[\d%$\u20b9\u20ac\u00a3]",
    re.IGNORECASE,
)
# A full stop after one of these does not end a sentence.
_ABBREVIATIONS = frozenset({"rs", "e.g", "i.e", "v", "vs", "mr", "mrs", "ms", "dr", "st", "no", "inc", "ltd", "pvt", "co"})


def _sentences(text: str) -> list[str]:
    """Split on [.!?] followed by whitespace and a capital letter, except after an abbreviation."""
    out, start = [], 0
    for m in re.finditer(r"[.!?](?=\s+[A-Z])", text):
        word = re.search(r"([A-Za-z.]+)$", text[start : m.start()])
        if m.group() == "." and word and word.group(1).lower().strip(".") in _ABBREVIATIONS:
            continue
        out.append(text[start : m.end()].strip())
        start = m.end()
    out.append(text[start:].strip())
    return [s for s in out if s]


def _trim_reasoning(text: str) -> str | None:
    """The clean part of the model's own words: at most two sentences, none that carry
    a number, a currency, or talk about the machinery (confidence, examples, scores...),
    and none that the stored length cut left unfinished."""
    text = " ".join(text.split())
    if not text:
        return None
    sentences = _sentences(text)
    if text.endswith("..."):
        sentences = sentences[:-1]
    kept = [s for s in sentences if not _PIPELINE_WORDS.search(s)][:_WHY_SENTENCES]
    out = " ".join(kept)
    if len(out) > _WHY_MAX_CHARS:
        out = out[:_WHY_MAX_CHARS].rsplit(" ", 1)[0].rstrip(",;:") + "..."
    return out or None


def _label_text(category: str, subcategory: str | None) -> str:
    return f"{category} > {subcategory}" if subcategory else category


def _model_agrees_with_label(raw: dict, item: dict) -> bool:
    """False when the model's words may describe another label than the one shown: a
    gate rewrote its answer, or the category it returned is not the stored one."""
    if "self_transfer_unverified" in (raw.get("caps_applied") or []):
        return False
    bucket = raw.get("calibration_bucket")
    if isinstance(bucket, str) and "/" in bucket:
        return bucket.split("/", 1)[1] == item.get("category")
    return True


def why_from_trace(raw, item: dict) -> str | None:
    """A sentence in plain words for why the card's own guess was offered, read from
    the stored reasoning trace (JSON text, a dict, or nothing). No percentages and no
    stage names. A missing or malformed trace has no reason: None, never an error."""
    if isinstance(raw, str):
        try:
            raw = json.loads(raw) if raw.strip() else None
        except json.JSONDecodeError:
            return None
    if not isinstance(raw, dict):
        return None
    label = _label(item.get("category"), item.get("subcategory"))
    own = raw.get("llm_reasoning")
    if isinstance(own, str) and _model_agrees_with_label(raw, item) and (text := _trim_reasoning(own)):
        return text
    if label is None:
        return None
    donors = [
        n for n in raw.get("neighbours") or []
        if isinstance(n, dict) and not n.get("below_floor")
        and n.get("category") == label[0] and n.get("source") in VERIFIED_SOURCES
    ]
    if donors:
        noun = "transaction" if len(donors) == 1 else "transactions"
        sub = label[1] if label[1] and all(n.get("subcategory") == label[1] for n in donors) else None
        return f"{len(donors)} similar {noun} you categorised went under {_label_text(label[0], sub)}."
    n = raw.get("counterparty_prior_n")
    if (
        raw.get("counterparty_prior_category") == label[0]
        and isinstance(n, int) and not isinstance(n, bool) and n >= 2
    ):
        payee = item.get("payee_all") or item.get("payee") or "this payee"
        return f"Your {n} earlier transactions to {payee} were mostly {label[0]}."
    stage = raw.get("stage")
    return _STAGE_WHY.get(stage) if isinstance(stage, str) else None


def _similar_labels(conn: sqlite3.Connection, items: list[dict]) -> dict[str, list[tuple[Label, str]]]:
    """{transaction_id: [(label, reason)]} from the verified payments nearest to
    each item, for the items given. Quietly empty without embeddings."""
    try:
        vectors = stored_embeddings(conn, [it["transaction_id"] for it in items])
        found = {
            it["transaction_id"]: [
                m["transaction_id"]
                for m in find_similar(
                    conn, vectors[it["transaction_id"]], top_k=settings.rag_top_k,
                    exclude_transaction_ids=[it["transaction_id"]],
                )
                if _is_evidence(m)
            ]
            for it in items if it["transaction_id"] in vectors
        }
    except sqlite3.OperationalError as e:
        if "no such" not in str(e):  # anything but "no embeddings here" is worth a look
            logger.warning("suggestions | similar payments unavailable | %s", e)
        else:
            logger.debug("suggestions | no embeddings | %s", e)
        return {}
    except Exception as e:
        logger.warning("suggestions | similar payments unavailable | %s", e)
        return {}

    neighbour_ids = sorted({n for ids in found.values() for n in ids})
    neighbours: dict[str, dict] = {}
    for chunk in _chunks(neighbour_ids):
        for row in conn.execute(
            f"""
            SELECT t.id, t.raw_description, t.debit_credit, a.category, a.subcategory
            FROM annotations a JOIN transactions t ON t.id = a.transaction_id
            WHERE t.id IN ({",".join("?" * len(chunk))})
              AND a.source IN ({",".join("?" * len(_VERIFIED))}) AND a.category != ? AND NOT a.no_teach
            """,
            (*chunk, *_VERIFIED, UNCATEGORIZED),
        ):
            neighbours[row["id"]] = dict(row)

    out: dict[str, list[tuple[Label, str]]] = {}
    for it in items:
        labels = []
        for nid in found.get(it["transaction_id"], []):
            n = neighbours.get(nid)
            if n is None or n["debit_credit"] != it["debit_credit"]:
                continue
            label = _label(n["category"], n["subcategory"])
            payee = parse_description(n["raw_description"]).counterparty or "a past transaction"
            if label:
                labels.append((label, _similar_reason(payee)))
        out[it["transaction_id"]] = labels
    return out


def _gap(days: int) -> str:
    return "the same day" if days == 0 else f"{days} day{'' if days == 1 else 's'} apart"


def _transfer_suggestion(found: dict) -> dict:
    day = date.fromisoformat(found["txn_date"])
    reason = f"Same amount, {_gap(found['gap_days'])}. Pairing keeps both out of spending."
    if found["matches"] > 1:
        reason = f"One of {found['matches']} possible matches. {reason}"
    return {
        "category": SELF_CATEGORY,
        "subcategory": SELF_SUBCATEGORY,
        "reason": reason,
        "pair_with": found["transaction_id"],
        "title": f"Moved {found['direction']} {found['account_label']}, {day.day} {day:%b}",
    }


def _add_transfer_suggestions(conn: sqlite3.Connection, items: list[dict]) -> None:
    """Put each card's transfer candidates ahead of its usual suggestions, within
    the cap. The card's own guess keeps a place, as it does without candidates."""
    found = transfer_candidates(conn, [it["transaction_id"] for it in items])
    for it in items:
        candidates = found.get(it["transaction_id"], [])[:MAX_TRANSFER_SUGGESTIONS]
        if not candidates:
            continue
        picks = [_transfer_suggestion(c) for c in candidates]
        usual = it["suggestions"]
        merged = (picks + usual)[:MAX_SUGGESTIONS]
        guess = _label(it["category"], it["subcategory"])
        own = next((s for s in usual if guess and (s["category"], s["subcategory"]) == guess), None)
        if own is not None and own not in merged:
            merged[-1] = own
        it["suggestions"] = merged


def attach_suggestions(conn: sqlite3.Connection, items: list[dict]) -> None:
    """Add `suggestions` ([{category, subcategory, reason}], at most three) to
    every queue item, in place."""
    history = _verified_history(conn, items)

    ranked: dict[str, dict[Label, str]] = {}
    guess_of: dict[str, Label | None] = {}
    for it in items:
        reasons: dict[Label, str] = {}
        counts = history.get((it["counterparty_key"], it["debit_credit"]), Counter())
        payee = it.get("payee_all") or it.get("payee") or "this payee"
        for label, n in sorted(counts.items(), key=lambda kv: (-kv[1], kv[0][0], kv[0][1] or "")):
            reasons[label] = _history_reason(n, payee)
        guess = _label(it["category"], it["subcategory"])
        guess_of[it["transaction_id"]] = guess
        if guess and guess not in reasons:
            reasons[guess] = _guess_reason(it)
        ranked[it["transaction_id"]] = reasons

    roomy = [it for it in items if len(ranked[it["transaction_id"]]) < MAX_SUGGESTIONS]
    for tid, labels in _similar_labels(conn, roomy).items():
        for label, reason in labels:
            ranked[tid].setdefault(label, reason)

    for it in items:
        tid = it["transaction_id"]
        top = list(ranked[tid].items())[:MAX_SUGGESTIONS]
        guess = guess_of[tid]
        # The card's own guess keeps a place even behind three well-supported labels.
        if guess and all(label != guess for label, _ in top):
            top[-1] = (guess, ranked[tid][guess])
        # A rule's own reason line already says it; a Why under it would repeat it.
        why = why_from_trace(it.get("reasoning"), it) if guess and it["source"] not in _SAYS_ITSELF else None
        it["suggestions"] = [
            {"category": label[0], "subcategory": label[1], "reason": reason}
            | ({"why": why} if why and label == guess else {})
            for label, reason in top
        ]
    _add_transfer_suggestions(conn, items)
