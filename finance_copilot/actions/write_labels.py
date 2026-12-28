"""Writes to labels: categorise, tag, confirm, set aside, pair and forget a payee.

An edit and the transactions decided again because of it are one change. The deciding
again is follow-up work (`follow_up`): it runs after the edit is committed, so a model
of the payment that is down never loses an answer. A route that must not keep the person
waiting for it takes the work over with `after_response` (write_common.py)."""
from __future__ import annotations

import logging
import sqlite3
from collections.abc import Callable
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field
from typing_extensions import TypedDict

from finance_copilot.actions.errors import ActionError
from finance_copilot.actions.filters import TransactionFilter
from finance_copilot.actions.registry import ActionInput, action, in_summary
from finance_copilot.actions.write_common import bulk_guard, count, later
from finance_copilot.db.queries.annotations import (
    get_annotation_by_transaction,
    guess_condition,
    insert_annotation,
    snooze_transaction,
    unsnooze_all,
    update_annotation,
    waiting_ids,
)
from finance_copilot.db.queries.app_settings import get_confidence_threshold
from finance_copilot.db.queries.categories import (
    CategoryError,
    require_category_ids,
    resolve_category_ids,
)
from finance_copilot.db.queries.common import dump_string_list, is_unknown, parse_string_list
from finance_copilot.db.queries.feedback_stats import classify_feedback, record_feedback
from finance_copilot.db.queries.learned_rules import list_learned_rules, suppress_learned_rule
from finance_copilot.db.queries.months import (
    closed_months_among,
    ids_touching_closed,
    refuse_closed_payments,
)
from finance_copilot.db.queries.payee import payee_labels, with_payee
from finance_copilot.db.queries.transactions import list_transactions
from finance_copilot.db.queries.transfers import link_pair, transfer_link, unpair, with_transfer
from finance_copilot.models.annotation import Annotation, AnnotationCreate
from finance_copilot.pipeline.annotate import (
    reevaluate_after_teaching,
    reevaluate_after_undo,
    reevaluation_candidates,
)
from finance_copilot.pipeline.embed import embed_transaction, embed_transactions
from finance_copilot.pipeline.pairing import check_can_pair
from finance_copilot.pipeline.sources import MACHINE_SOURCES, MODEL_SOURCES

logger = logging.getLogger(__name__)

CHANGED_ELSEWHERE = "That transaction's category changed elsewhere. Reload and try again."
_ALREADY_SORTED = "This transaction was just categorised. Reopen it to change its category."
_LABEL_COLUMNS = ("category", "subcategory", "category_id", "subcategory_id")


# --- after the commit --------------------------------------------------------------------


class _Taught(BaseModel):
    reevaluated: list[dict] = Field(default_factory=list)
    reevaluation_failed: bool = False


def _teach(conn: sqlite3.Connection, out: _Taught, change, decide: Callable[[], list[dict]]) -> None:
    """Run `decide` (embed, then decide others again into this change) now or later. Its
    failure must not read as a failed edit, so the answer says it did not run."""

    def work(own: sqlite3.Connection) -> None:
        try:
            out.reevaluated = decide(own)
        except ActionError as e:  # the change was undone before its follow-up ran
            logger.info("no re-evaluation for change %s: %s", change.id, e.message)
            own.rollback()
            out.reevaluation_failed = True
        except Exception:
            logger.exception("re-evaluation after change %s failed", change.id)
            own.rollback()
            out.reevaluation_failed = True

    later(conn, work)


def _taught_one(transaction_id: str, change):
    def decide(conn):
        embed_transaction(conn, transaction_id)
        # Only now: the neighbours of a payment that was never embedded are found by
        # the vector the line above just stored.
        return reevaluate_after_teaching(
            conn, [transaction_id], reevaluation_candidates(conn, [transaction_id]), change.extend)

    return decide


def _taught_many(transaction_ids: list[str], change):
    def decide(conn):
        embed_transactions(conn, transaction_ids)
        if change.quiet:
            return []
        candidates = [c for c in reevaluation_candidates(conn, transaction_ids) if c not in change.left_out]
        return reevaluate_after_teaching(conn, transaction_ids, candidates, change.extend)

    return decide


def _after_undo(conn: sqlite3.Connection, undone) -> None:
    """The labels made since that rested on what was undone are decided again, wherever
    the undo was asked for."""
    try:
        undone.extra["reevaluated"] = reevaluate_after_undo(conn, undone.taught, undone.since, undone.transactions)
        undone.extra["reevaluation_failed"] = False
    except Exception:
        logger.exception("re-evaluation after undoing change %s failed", undone.change_id)
        conn.rollback()
        undone.extra.update(reevaluated=[], reevaluation_failed=True)


# --- words -------------------------------------------------------------------------------


def _payees(conn: sqlite3.Connection, transaction_ids: list[str]) -> list[str]:
    """What each of these transactions is called, in the order given; "" for one with
    nothing to call it."""
    rows = [dict(r) for r in conn.execute(
        "SELECT t.* FROM json_each(?) j JOIN transactions t ON t.id = j.value ORDER BY j.key",
        (dump_string_list(transaction_ids),))]
    return [r["payee"] or "" for r in with_payee(conn, rows)]


def _name(conn: sqlite3.Connection, transaction_id: str) -> str:
    """The payee as a summary says it. Ask before writing: a merchant in the change
    would otherwise stand in for the payee."""
    return in_summary(next(iter(_payees(conn, [transaction_id])), "")) or "a transaction"


def _who(conn: sqlite3.Connection, transaction_ids: list[str]) -> str:
    """"3 transactions to Blue Tokai" ("from" for money in), "a transaction to ..." for
    one. Without the name when they are not one payee's, or some went out and some came
    in. Ask before writing, as for `_name`."""
    # Keys first: naming each of hundreds of transactions to find they differ is waste.
    keys, directions, direction = conn.execute(
        "SELECT COUNT(DISTINCT COALESCE(counterparty_key, id)), COUNT(DISTINCT debit_credit), MIN(debit_credit) "
        "FROM transactions WHERE id IN (SELECT value FROM json_each(?))",
        (dump_string_list(transaction_ids),)).fetchone()
    names = set(_payees(conn, transaction_ids)) if keys == 1 and directions == 1 else set()
    name = names.pop() if len(names) == 1 else ""
    preposition = "from" if direction == "credit" else "to"
    n = len(transaction_ids)
    what = "a transaction" if n == 1 else count(n, 'transaction')
    return what + (f" {preposition} {in_summary(name)}" if name else "")


def _pair_name(category: str, subcategory: str | None) -> str:
    category = in_summary(category)
    return f"{category} \u203a {in_summary(subcategory)}" if subcategory else category


def _tagged(who: str, tags: list[str]) -> str:
    return f"Tagged {who}: {', '.join(in_summary(t) for t in tags)}" if tags else f"Removed the tags on {who}"


# --- writing one label -------------------------------------------------------------------


def _apply_correction(conn: sqlite3.Connection, existing: dict, patch: dict, *, decision: bool = True) -> None:
    """Record calibration feedback against the machine label, then apply."""
    if existing["source"] in MODEL_SOURCES:
        record_feedback(conn, existing["source"], existing["category"], classify_feedback(existing, patch))
    update_annotation(conn, existing["id"], patch, decision=decision)


def _apply_confirmation(conn: sqlite3.Connection, existing: dict) -> None:
    """A human vouches for the label as is."""
    if existing["source"] in MODEL_SOURCES:
        record_feedback(conn, existing["source"], existing["category"], "confirmed")
    update_annotation(conn, existing["id"], {"confidence": 1.0})


def _new_label(transaction_id: str, values: dict, source: str, confidence: float) -> Annotation:
    return Annotation(
        transaction_id=transaction_id,
        merchant=values.get("merchant"),
        category=values["category"],
        subcategory=values.get("subcategory"),
        tags=dump_string_list(values.get("tags")),
        confidence=confidence,
        source=source,
    )


def _checked_ids(conn: sqlite3.Connection, category: str, subcategory: str | None) -> tuple:
    try:
        return require_category_ids(conn, category, subcategory)
    except CategoryError as e:
        raise ActionError("invalid_input", str(e)) from e


def _existing(conn: sqlite3.Connection, transaction_id: str) -> dict:
    found = get_annotation_by_transaction(conn, transaction_id)
    if found is None:
        raise ActionError("not_found", CHANGED_ELSEWHERE)
    return found


# --- set_category ------------------------------------------------------------------------


class LabelValues(TypedDict, total=False):
    """Only what is given is written; a null clears the merchant, subcategory or tags."""

    __pydantic_config__ = ConfigDict(extra="forbid")

    category: str
    subcategory: str | None
    merchant: str | None
    tags: list[str] | None
    confidence: float


def _add(conn: sqlite3.Connection, transaction_id: str, values: dict, source: str) -> None:
    _checked_ids(conn, values["category"], values.get("subcategory"))
    if conn.execute("SELECT 1 FROM transactions WHERE id = ?", (transaction_id,)).fetchone() is None:
        raise ActionError("not_found", "Transaction not found")
    # insert_annotation never overwrites; an existing annotation must be edited so its
    # original_source/reasoning history survives.
    confidence = values.get("confidence", 1.0 if source == "manual" else 0.0)
    if not insert_annotation(conn, _new_label(transaction_id, values, source, confidence)):
        raise ActionError("conflict", _ALREADY_SORTED)


def _edit(conn: sqlite3.Connection, existing: dict, values: dict) -> bool:
    """Write the given fields onto one label; whether there was anything to write."""
    patch = dict(values)
    if "tags" in patch:
        patch["tags"] = dump_string_list(patch["tags"])
    if "category" in patch or "subcategory" in patch:
        category = patch.get("category", existing["category"])
        subcategory = patch.get("subcategory", existing.get("subcategory"))
        category_id, subcategory_id = resolve_category_ids(conn, category, subcategory)
        # Strict only for values the caller sent; inherited stale names (e.g. an
        # old LLM free-text subcategory) just leave the id NULL.
        if "category" in patch and category_id is None:
            raise ActionError("invalid_input", f"Unknown category: {category}")
        if "subcategory" in patch and subcategory and subcategory_id is None:
            raise ActionError("invalid_input", f"Unknown subcategory under {category}: {subcategory}")
        patch.update(category_id=category_id, subcategory_id=subcategory_id)
        # An edit form sends the label it shows. When that is the label already stored it
        # is no change to the category. On an open month saving it still counts as the
        # person's decision (source becomes manual). On a closed month the label is
        # locked, so only the words go through and the source stays.
        if (category, subcategory) == (existing["category"], existing.get("subcategory")) and closed_months_among(
            conn, [r[0] for r in conn.execute(
                "SELECT substr(txn_date, 1, 7) FROM transactions WHERE id = ?", (existing["transaction_id"],))]
        ):
            for column in _LABEL_COLUMNS:
                patch.pop(column, None)
    if patch:
        _apply_correction(conn, existing, patch, decision=bool(set(patch) - {"merchant", "tags"}))
    return bool(patch)


# The sources the create route takes. Not "pair", which only pairing writes.
LabelSource = AnnotationCreate.model_fields["source"].annotation


@action(name="set_category", effect="write", summary="Categorise transactions",
        tier="change", destructive=False, idempotent=True, always=True)
class SetCategory:
    """`source` says where a new label came from, for the create route and the pipeline's
    callers. It is not for agents: an agent leaves it "manual", the person's own word."""

    class Input(ActionInput):
        transaction_ids: list[str]
        values: LabelValues
        # "new": one transaction that has no label. "edit": one label, any of its fields.
        # "answer": the same category for every transaction named, labelled or not.
        how: Literal["new", "edit", "answer"] = "answer"
        source: LabelSource = "manual"  # of a new label; not for agents

    class Output(_Taught):
        updated: list[str] = Field(default_factory=list)
        unchanged: list[str] = Field(default_factory=list)  # named, already so, and not written
        skipped: list[str] = Field(default_factory=list)

    class AgentInput(ActionInput):
        filter: TransactionFilter | None = Field(
            None, description="Every transaction it matches. This or transaction_ids, not both")
        transaction_ids: list[str] | None = Field(
            None, description="Ids from search_payments. These or a filter, not both")
        category: str = Field(description="From list_categories")
        subcategory: str | None = Field(
            None, description="Under that category. Empty: none")
        merchant: str | None = Field(None, description="Merchant name. Empty clears it")
        tags: list[str] | None = Field(
            None, description="Replaces their tags; empty clears. Left out: unchanged")

    @staticmethod
    def from_agent(conn, inp) -> SetCategory.Input:
        """The ids are fixed now, so what is approved is what matched when it was asked."""
        if (inp.filter is None) == (inp.transaction_ids is None):
            raise ActionError("invalid_input", "Give a filter or transaction_ids, one of the two.")
        if inp.filter is None:
            ids = inp.transaction_ids
            if not ids:
                raise ActionError("invalid_input", "Name at least one transaction.")
            known = {r[0] for r in conn.execute(
                "SELECT id FROM transactions WHERE id IN (SELECT value FROM json_each(?))", (dump_string_list(ids),))}
            if unknown := [t for t in ids if t not in known]:
                raise ActionError("not_found", f"There is no transaction with the id {unknown[0]!r}.")
        else:
            query = inp.filter.query(conn)
            # A filter that limits nothing is every transaction there is.
            if all(value in (None, "", []) for value in query.values()):
                raise ActionError("invalid_input", "The filter is empty. Say which transactions.")
            ids = [t["id"] for t in list_transactions(conn, **query)]
            if not ids:
                raise ActionError("not_found", "No transaction matches that filter.")
        values = {name: getattr(inp, name) for name in ("category", "subcategory", "merchant", "tags")
                  if name in inp.model_fields_set}
        return SetCategory.Input(transaction_ids=ids, values=values)

    after_undo = staticmethod(_after_undo)

    @staticmethod
    def leave_out(inp: SetCategory.Input, ids: set[str]) -> SetCategory.Input:
        return inp.model_copy(update={"transaction_ids": [t for t in inp.transaction_ids if t not in ids]})

    @staticmethod
    def apply(conn, inp, change) -> SetCategory.Output:
        values = dict(inp.values)
        if inp.how != "answer" and len(inp.transaction_ids) != 1:
            raise ActionError("invalid_input", "Name one transaction.")
        if inp.how != "edit" and "category" not in values:
            raise ActionError("invalid_input", "Name a category.")
        if inp.how == "answer":
            return SetCategory._answer(conn, inp.transaction_ids, values, change)
        tid = inp.transaction_ids[0]
        who, name = _who(conn, [tid]), _name(conn, tid)
        if inp.how == "new":
            _add(conn, tid, values, inp.source)
            change.summary = f"Put {who} in {_pair_name(values['category'], values.get('subcategory'))}"
            return SetCategory.Output(updated=[tid])
        existing = _existing(conn, tid)
        if not _edit(conn, existing, values):
            return SetCategory.Output()
        now = _existing(conn, tid)
        moved = now["subcategory"] != existing["subcategory"]
        if moved or now["category"] != existing["category"]:
            category = _pair_name(now["category"], now["subcategory"] if moved else None)
            change.summary = f"Put {who} in {category}"
        elif existing["source"] in MACHINE_SOURCES and now["source"] not in MACHINE_SOURCES:
            change.summary = f"Confirmed {name} as {in_summary(now['category'])}"
        elif now["merchant"] == existing["merchant"] and \
                parse_string_list(now["tags"]) != parse_string_list(existing["tags"]):
            change.summary = _tagged(name, parse_string_list(now["tags"]))
        else:
            change.summary = f"Edited {name}"
        return SetCategory.Output(updated=[tid])

    @staticmethod
    def _answer(conn, transaction_ids, values, change) -> SetCategory.Output:
        """One answer for a group applies to all of it or none: a transaction in a closed
        month refuses the whole request. One that is gone is skipped."""
        category_id, subcategory_id = _checked_ids(conn, values["category"], values.get("subcategory"))
        patch = {
            "category": values["category"], "subcategory": values.get("subcategory"),
            "category_id": category_id, "subcategory_id": subcategory_id, "confidence": 1.0,
        }
        if "merchant" in values:
            patch["merchant"] = values["merchant"]
        if "tags" in values:
            patch["tags"] = dump_string_list(values["tags"])
        ids = list(dict.fromkeys(transaction_ids))
        refuse_closed_payments(conn, ids, action="change these transactions", with_partners=True)
        known = {r[0] for r in conn.execute(
            "SELECT id FROM transactions WHERE id IN (SELECT value FROM json_each(?))", (dump_string_list(ids),))}
        taught, changed = [t for t in ids if t in known], set()
        # An assistant that names a category again has not asked to drop what is under it;
        # it sends empty text for that. The app sends the label it shows.
        keep_under = "subcategory" not in values and change.actor != "ui"

        def wanted_of(existing: dict) -> dict:
            wanted = dict(patch)
            if keep_under and existing["category"] == values["category"]:
                del wanted["subcategory"], wanted["subcategory_id"]
            return wanted

        # What Check asks of the person about these: a label of the same words is theirs after
        # an answer, and leaves it.
        condition, params = guess_condition(get_confidence_threshold(conn))
        guesses = {r[0] for r in conn.execute(
            "SELECT t.id FROM transactions t LEFT JOIN annotations a ON a.transaction_id = t.id "
            f"WHERE t.id IN (SELECT value FROM json_each(?)) AND {condition}", (dump_string_list(ids), *params))}

        def differs(tid: str, existing: dict | None) -> set[str]:
            """What a person would see change about `tid`, asked before it is written."""
            if existing is None:
                return {"category", "subcategory"} if patch["subcategory"] else {"category"}
            wanted = wanted_of(existing)
            found = {c for c in ("category", "subcategory") if c in wanted and existing[c] != wanted[c]}
            # In the app a machine label made the person's is a change however sure it was.
            if tid in guesses or (change.actor == "ui" and existing["source"] in MACHINE_SOURCES):
                found.add("checked")
            if "merchant" in patch and (existing["merchant"] or "") != (patch["merchant"] or ""):
                found.add("merchant")
            if "tags" in patch and parse_string_list(existing["tags"]) != parse_string_list(patch["tags"]):
                found.add("tags")
            if conn.execute("SELECT review_snoozed_at FROM transactions WHERE id = ?", (tid,)).fetchone()[0]:
                found.add("set aside")
            return found

        changing = [t for t in taught if differs(t, get_annotation_by_transaction(conn, t))]
        # A person saying a label again is an answer, and is written. An assistant naming what
        # already is was not shown to them, so it is left alone.
        written = taught if change.actor == "ui" else changing
        writes = set(written)
        unchanged = [t for t in taught if t not in writes]
        # Named before the writing: a new merchant can change what a payee is called.
        who = _who(conn, changing or written) if written else ""
        with bulk_guard(conn, change, written):
            for tid in written:
                existing = get_annotation_by_transaction(conn, tid)
                changed.update(differs(tid, existing))
                if existing is None and insert_annotation(conn, _new_label(tid, values, "manual", 1.0)):
                    continue
                # A label that appeared since the look (a sorting run) is corrected too.
                existing = existing or _existing(conn, tid)
                _apply_correction(conn, existing, wanted_of(existing))
        if written:
            if changed & {"category", "subcategory"}:
                category = _pair_name(values["category"], patch["subcategory"] if "subcategory" in changed else None)
                change.summary = f"Put {who} in {category}"
            elif "checked" not in changed and "merchant" in changed:
                change.summary = f"Edited {who}"
            elif "checked" not in changed and "tags" in changed:
                change.summary = _tagged(who, parse_string_list(patch["tags"]))
            else:
                change.summary = f"Confirmed {who} as {in_summary(values['category'])}"
        return SetCategory.Output(
            updated=written, unchanged=unchanged, skipped=[t for t in transaction_ids if t not in known])

    @staticmethod
    def follow_up(conn, inp, out, change) -> None:
        """The new labels are embedded (when matching is on), so that similar transactions
        are compared with them. Then the machine labels they could change are decided again,
        by the rules and those stored comparisons, never by the sorting model. When an
        assistant's one change covers several payees, nothing is decided again."""
        if not out.updated or (inp.how == "new" and inp.source != "manual"):
            if inp.how == "new":
                embed_transaction(conn, inp.transaction_ids[0])
            return
        decide = _taught_many if inp.how == "answer" else _taught_one
        target = out.updated if inp.how == "answer" else out.updated[0]
        _teach(conn, out, change, decide(target, change))


@action(name="set_tags", effect="write", summary="Set the tags on one transaction",
        tier="change", destructive=False, idempotent=True, always=True)
class SetTags:
    class Input(ActionInput):
        transaction_id: str = Field(description="Id from search_payments")
        tags: list[str] | None = Field(None, description="Every tag it should have. null or empty removes them")

    class AgentInput(ActionInput):
        transaction_id: str = Field(description="Id from search_payments")
        tags: list[str] = Field(description="All its tags. Empty list clears")

    needed = {"tags": "tags is needed. Send an empty list to clear them."}

    @staticmethod
    def from_agent(conn, inp) -> SetTags.Input:
        return SetTags.Input(**inp.model_dump())

    class Output(_Taught):
        transaction_id: str

    @staticmethod
    def apply(conn, inp, change) -> SetTags.Output:
        _edit(conn, _existing(conn, inp.transaction_id), {"tags": inp.tags})
        change.summary = _tagged(_name(conn, inp.transaction_id), inp.tags or [])
        return SetTags.Output(transaction_id=inp.transaction_id)

    @staticmethod
    def follow_up(conn, inp, out, change) -> None:
        """The transaction is embedded again (when matching is on) with its label, and the
        machine labels it could change are decided again, never by the sorting model."""
        _teach(conn, out, change, _taught_one(inp.transaction_id, change))


# --- confirm_guess -----------------------------------------------------------------------


class Seen(BaseModel):
    model_config = ConfigDict(extra="forbid")

    transaction_id: str
    # The label the person saw on it, which is the label they are vouching for.
    category: str
    subcategory: str | None = None


def _changed_guesses(conn: sqlite3.Connection, items: list[Seen]) -> list[str]:
    """The ids that are no longer a best guess carrying the label that was seen."""
    condition, params = guess_condition(get_confidence_threshold(conn))
    ids = [i.transaction_id for i in items]
    current = {
        row["id"]: (row["category"], row["subcategory"])
        for row in conn.execute(
            "SELECT t.id, a.category, a.subcategory FROM transactions t "
            "LEFT JOIN annotations a ON a.transaction_id = t.id "
            f"WHERE t.id IN (SELECT value FROM json_each(?)) AND {condition}",
            (dump_string_list(ids), *params),
        )
    }
    return list(dict.fromkeys(
        i.transaction_id for i in items if current.get(i.transaction_id) != (i.category, i.subcategory)
    ))


NO_REAL_GUESS = "no_real_guess"  # an ActionError's reason, for a door with more to say
_NAMED = 40  # ids in that refusal


@action(name="confirm_guess", effect="write", summary="Confirm the category a transaction was given",
        tier="change", destructive=False, idempotent=True, always=True)
class ConfirmGuess:
    class Input(ActionInput):
        items: list[Seen] = Field(min_length=1)
        # Many at once: every one must still be a best guess, or nothing is confirmed.
        # Otherwise exactly one, whoever labelled it, as long as the category still is.
        guesses_only: bool = True

    class Output(_Taught):
        updated: list[str]

    class AgentInput(ActionInput):
        transaction_ids: list[str] = Field(
            min_length=1, description="Ids of right guesses: search_payments, state guessed")

    @staticmethod
    def from_agent(conn, inp) -> ConfirmGuess.Input:
        """The labels are read now: these are the ones the person is shown."""
        ids = list(dict.fromkeys(inp.transaction_ids))
        waiting = waiting_ids(conn, get_confidence_threshold(conn), ids)
        items, unknown = [], []
        for tid in ids:
            found = get_annotation_by_transaction(conn, tid)
            label = (found["category"], found["subcategory"]) if found else (None, None)
            if tid in waiting and is_unknown(*label):
                unknown.append(tid)
            elif found is not None:
                items.append(Seen(transaction_id=tid, category=label[0], subcategory=label[1]))
        if unknown:
            # No count: where amounts are hidden, a number of 10 or more is rewritten.
            named = ", ".join(unknown[:_NAMED]) + (", and more" if len(unknown) > _NAMED else "")
            rest = ", and confirm the others in a separate call" if len(unknown) < len(ids) else ""
            raise ActionError(
                "invalid_input",
                f"Some of these have no real guess (none, or Unknown), so nothing was confirmed: {named}. "
                f"Ask the person what those were for{rest}.", reason=NO_REAL_GUESS)
        if len(items) != len(ids) or _changed_guesses(conn, items):
            raise ActionError(
                "invalid_input",
                "Only guesses waiting to be checked can be confirmed. search_payments with state guessed lists them.")
        return ConfirmGuess.Input(items=items)

    after_undo = staticmethod(_after_undo)

    @staticmethod
    def leave_out(inp: ConfirmGuess.Input, ids: set[str]) -> ConfirmGuess.Input:
        return inp.model_copy(update={"items": [i for i in inp.items if i.transaction_id not in ids]})

    @staticmethod
    def apply(conn, inp, change) -> ConfirmGuess.Output:
        ids = list(dict.fromkeys(i.transaction_id for i in inp.items))
        if inp.guesses_only:
            refuse_closed_payments(conn, ids, action="change these transactions")
            changed = _changed_guesses(conn, inp.items)
            if changed:
                error = ActionError(
                    "conflict", "Some of these guesses have changed since they were shown. Nothing was confirmed.",
                    changed=changed)
                error.extra["code"] = "guesses_changed"
                raise error
        else:
            if len(inp.items) != 1:
                raise ActionError("invalid_input", "Name one transaction.")
            current = _existing(conn, ids[0])["category"]
            if current != inp.items[0].category:
                raise ActionError("conflict", f"This transaction is now categorised as {current}")
        with bulk_guard(conn, change, ids):
            for tid in ids:
                _apply_confirmation(conn, _existing(conn, tid))
        if len(ids) == 1:
            change.summary = f"Confirmed {_name(conn, ids[0])} as {in_summary(inp.items[0].category)}"
        else:
            change.summary = f"Confirmed {_who(conn, ids)}"
        return ConfirmGuess.Output(updated=ids)

    @staticmethod
    def follow_up(conn, inp, out, change) -> None:
        """The confirmed transactions are embedded (when matching is on), and the machine
        labels they could change are decided again, never by the sorting model. When an
        assistant's one change covers several payees, nothing is decided again."""
        if not inp.guesses_only:
            _teach(conn, out, change, _taught_one(out.updated[0], change))
            return

        def decide(own):
            embed_transactions(own, out.updated)
            if change.quiet:
                return []
            # Searched one payment at a time, as single confirms do: a lone payment's
            # neighbours are looked for too, not only its payee's other payments.
            candidates = dict.fromkeys(c for tid in out.updated for c in reevaluation_candidates(own, [tid]))
            return reevaluate_after_teaching(
                own, out.updated, [c for c in candidates if c not in out.updated and c not in change.left_out],
                change.extend)

        _teach(conn, out, change, decide)


# --- apply_to_similar --------------------------------------------------------------------


@action(name="apply_to_similar", effect="write", summary="Copy one label onto similar transactions",
        tier="change", destructive=False, idempotent=True)
class ApplyToSimilar:
    class Input(ActionInput):
        annotation_id: str
        transaction_ids: list[str]

    class Output(_Taught):
        applied: int
        skipped: int

    class AgentInput(ActionInput):
        from_transaction_id: str = Field(description="The transaction whose category is copied")
        transaction_ids: list[str] = Field(
            min_length=1, description="The transactions to copy it onto. Only machine guesses are replaced")

    @staticmethod
    def from_agent(conn, inp) -> ApplyToSimilar.Input:
        donor = get_annotation_by_transaction(conn, inp.from_transaction_id)
        if donor is None:
            raise ActionError("not_found", "That transaction has no category to copy.")
        return ApplyToSimilar.Input(annotation_id=donor["id"], transaction_ids=inp.transaction_ids)

    after_undo = staticmethod(_after_undo)

    @staticmethod
    def leave_out(inp: ApplyToSimilar.Input, ids: set[str]) -> ApplyToSimilar.Input:
        return inp.model_copy(update={"transaction_ids": [t for t in inp.transaction_ids if t not in ids]})

    @staticmethod
    def apply(conn, inp, change) -> ApplyToSimilar.Output:
        """Each target is a human decision (the person selected it). Only machine labels
        outside closed months are overwritten."""
        donor = conn.execute("SELECT * FROM annotations WHERE id = ?", (inp.annotation_id,)).fetchone()
        if donor is None:
            raise ActionError("not_found", CHANGED_ELSEWHERE)
        # An old label can hold names with no ids: find them, so a rename reaches the copies.
        category_id, subcategory_id = resolve_category_ids(conn, donor["category"], donor["subcategory"])
        patch = {
            "category": donor["category"],
            "category_id": donor["category_id"] or category_id,
            "subcategory": donor["subcategory"],
            "subcategory_id": donor["subcategory_id"] or subcategory_id,
            "merchant": donor["merchant"],
            "tags": donor["tags"],
            "confidence": 1.0,
        }
        frozen = ids_touching_closed(conn, list(dict.fromkeys(inp.transaction_ids)))
        targets: dict[str, dict] = {}
        skipped, moved = 0, False
        for tid in inp.transaction_ids:
            target = get_annotation_by_transaction(conn, tid)
            if target is None or target["source"] not in MACHINE_SOURCES or tid in frozen or tid in targets:
                skipped += 1
                continue
            targets[tid] = target
        applied = list(targets)
        who = _who(conn, applied) if applied else ""  # before the donor's merchant is on them
        with bulk_guard(conn, change, inp.transaction_ids):
            for target in targets.values():
                moved |= target["subcategory"] != donor["subcategory"]
                _apply_correction(conn, target, patch)
        if applied:
            category = _pair_name(donor["category"], donor["subcategory"] if moved else None)
            change.summary = f"Put {who} in {category}"
        return ApplyToSimilar.Output(applied=len(applied), skipped=skipped)

    @staticmethod
    def follow_up(conn, inp, out, change) -> None:
        _teach(conn, out, change, _taught_many(list(inp.transaction_ids), change))


# --- set aside ---------------------------------------------------------------------------


@action(name="skip_item", effect="write", summary="Set one transaction aside, out of Check",
        tier="change", destructive=False, idempotent=True, always=True)
class SkipItem:
    class Input(ActionInput):
        transaction_id: str = Field(description="Id from search_payments")

    class Output(BaseModel):
        transaction_id: str

    @staticmethod
    def apply(conn, inp, change) -> SkipItem.Output:
        if not snooze_transaction(conn, inp.transaction_id):
            raise ActionError("not_found", f"Transaction {inp.transaction_id} not found")
        change.summary = f"Set aside {_name(conn, inp.transaction_id)}"
        return SkipItem.Output(transaction_id=inp.transaction_id)


@action(name="unsnooze", effect="write", summary="Bring every transaction set aside back into Check",
        tier="change", destructive=False, idempotent=True)
class Unsnooze:
    class Input(ActionInput):
        pass

    class Output(BaseModel):
        restored: int

    @staticmethod
    def apply(conn, inp, change) -> Unsnooze.Output:
        restored = unsnooze_all(conn, get_confidence_threshold(conn))
        # Some of what was set aside has been answered since and does not come back.
        change.summary = f"Brought back {count(restored, 'transaction')} set aside" if restored else "Cleared what was set aside"
        return Unsnooze.Output(restored=restored)


# --- transfers ---------------------------------------------------------------------------


def _must_exist(conn: sqlite3.Connection, transaction_id: str) -> None:
    if conn.execute("SELECT 1 FROM transactions WHERE id = ?", (transaction_id,)).fetchone() is None:
        raise ActionError("not_found", "That transaction is gone. Reload the list.")


@action(name="pair_movements", effect="write", summary="Pair a debit and a credit as a transfer between the person's own accounts",
        tier="change", destructive=False, idempotent=True, always=True)
class PairMovements:
    class Input(ActionInput):
        transaction_id: str = Field(description="Id from search_payments")
        with_transaction_id: str = Field(description="The other side, in another account")

    class Output(BaseModel):
        transaction_ids: list[str]

    @staticmethod
    def apply(conn, inp, change) -> PairMovements.Output:
        ids = [inp.transaction_id, inp.with_transaction_id]
        for tid in ids:
            _must_exist(conn, tid)
        fit = check_can_pair(conn, *ids)
        if fit is None:
            raise ActionError(
                "conflict",
                "These two transactions can't be paired any more. One may have been paired or categorised since.")
        names = [_name(conn, t) for t in ids]  # as they were before the pair's labels
        link_pair(conn, *fit)
        change.summary = "Paired {} and {} as a transfer".format(*names)
        return PairMovements.Output(transaction_ids=ids)


@action(name="unpair_movements", effect="write", summary="Take a transfer apart",
        tier="change", destructive=True, idempotent=True, always=True)
class UnpairMovements:
    class Input(ActionInput):
        transaction_id: str = Field(description="Either side of the transfer")

    class Output(BaseModel):
        unpaired: list[str]
        to_sort: list[str]
        account_labels: dict[str, str]

    @staticmethod
    def apply(conn, inp, change) -> UnpairMovements.Output:
        _must_exist(conn, inp.transaction_id)
        link = transfer_link(conn, inp.transaction_id)
        if link is None:
            raise ActionError("conflict", "That transaction is not paired.")
        ids = [link["txn_a"], link["txn_b"]]
        # Each side's link names the other's account, so the other's row says this one's.
        sides = with_transfer(conn, [{"id": t} for t in ids])
        labels = {
            sides[1]["id"]: sides[0]["transfer"]["account_label"],
            sides[0]["id"]: sides[1]["transfer"]["account_label"],
        }
        names = [_name(conn, t) for t in ids]
        unpair(conn, inp.transaction_id, remember=True)
        change.summary = "Unpaired {} and {}".format(*names)
        return UnpairMovements.Output(
            unpaired=ids,
            to_sort=[t for t in ids if get_annotation_by_transaction(conn, t) is None],
            account_labels=labels,
        )


# --- learned rules -----------------------------------------------------------------------


@action(name="forget_payee", effect="write", summary="Stop giving a payee the category remembered for it",
        tier="change", destructive=True, idempotent=True, always=True)
class ForgetPayee:
    class Input(ActionInput):
        counterparty_key: str
        direction: Literal["debit", "credit"]

    class Output(BaseModel):
        pass

    class AgentInput(ActionInput):
        payee_key: str = Field(description="The payee_key of a remembered_payee row of list_rules")
        direction: Literal["in", "out"] = Field(description="The direction on that row")

    @staticmethod
    def from_agent(conn, inp) -> ForgetPayee.Input:
        direction = "debit" if inp.direction == "out" else "credit"
        if not any(r.counterparty_key == inp.payee_key and r.direction == direction
                   for r in list_learned_rules(conn)):
            raise ActionError("not_found", "No category is remembered for that payee. list_rules has them.")
        return ForgetPayee.Input(counterparty_key=inp.payee_key, direction=direction)

    @staticmethod
    def apply(conn, inp, change) -> ForgetPayee.Output:
        suppress_learned_rule(conn, inp.counterparty_key, inp.direction)
        payee = payee_labels(conn, [inp.counterparty_key]).get(inp.counterparty_key, inp.counterparty_key)
        change.summary = f"Forgot the remembered category for {in_summary(payee)}"
        return ForgetPayee.Output()
