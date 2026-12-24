"""The user's rules, and the policies that answer a whole class of review questions.

What a policy decides again is part of the policy's change, so undoing the change takes
those labels back. After an undo the labels are decided once more by what is left.
"""
from __future__ import annotations

import json
import logging
from typing import Literal

from pydantic import BaseModel, Field

from finance_copilot.actions.errors import ActionError
from finance_copilot.actions.registry import ActionInput, action, in_summary
from finance_copilot.actions.write_common import (
    PatchInput,
    bulk_guard,
    category_refusals,
    count,
    deferring,
    later,
    sent,
)
from finance_copilot.db.connection import write_transaction
from finance_copilot.db.queries.app_settings import get_confidence_threshold
from finance_copilot.db.queries.review_policies import (
    SMALL_PERSONAL_PAYMENT,
    create_policy,
    delete_policy,
    get_policy,
    update_policy,
)
from finance_copilot.db.queries.user_rules import (
    apply_rule_to_existing,
    create_user_rule,
    delete_user_rule,
    get_user_rule,
    matching_ids,
    update_user_rule,
)

logger = logging.getLogger(__name__)


def _twice(conn, change, decide) -> bool:
    """Run `decide`, and once more if it fails. False when both tries failed."""
    for _ in range(2):
        try:
            decide()
            return True
        except ActionError:
            return True  # undone meanwhile: there is nothing left to decide
        except Exception:
            logger.exception("deciding again after change %s failed", change.id)
            conn.rollback()
    return False


def _keep_under(edits: dict, current: dict, change) -> None:
    """An assistant that names the category a rule already has keeps its subcategory, as
    it does a label's; it sends empty text to drop it."""
    if change.actor != "ui" and "subcategory" not in edits and edits.get("category") == current["category"]:
        edits["subcategory"] = current["subcategory"]


def _rule(conn, rule_id: str) -> dict:
    rule = get_user_rule(conn, rule_id)
    if rule is None:
        raise ActionError("not_found", "Rule not found")
    return rule


class _Rule(BaseModel):
    rule_id: str


@action(name="create_rule", effect="write", summary="Add a rule that sorts transactions by a word or phrase",
        tier="change", destructive=False, idempotent=False, always=True)
class CreateRule:
    class Input(ActionInput):
        pattern: str = Field(description="The word or phrase a transaction's bank line has to hold")
        category: str = Field(description="The category name, from list_categories")
        subcategory: str | None = Field(None, description="A subcategory name under that category")
        merchant: str | None = Field(None, description="The merchant name to give them")

    Output = _Rule

    @staticmethod
    def apply(conn, inp, change) -> _Rule:
        with category_refusals():
            rule = create_user_rule(conn, inp.pattern, inp.category, inp.subcategory, inp.merchant)
        change.summary = f"Added a rule for {in_summary(rule['pattern'])}"
        return _Rule(rule_id=rule["id"])


@action(name="update_rule", effect="write", summary="Change a rule, or switch it on or off",
        tier="change", destructive=False, idempotent=True, always=True)
class UpdateRule:
    unclearable = {"pattern": "A rule needs a word or phrase to match.", "category": "A rule needs a category."}

    class Input(PatchInput):
        rule_id: str = Field(description="A rule's id, from list_rules")
        pattern: str | None = Field(None, description="The new word or phrase")
        category: str | None = Field(None, description="The new category name")
        subcategory: str | None = Field(None, description="The new subcategory name. Empty text leaves none")
        merchant: str | None = Field(None, description="The new merchant name. Empty text clears it")
        enabled: bool | None = Field(None, description="false switches the rule off")

    Output = _Rule

    @staticmethod
    def apply(conn, inp, change) -> _Rule:
        current = _rule(conn, inp.rule_id)
        edits = sent(inp, "rule_id")
        if "pattern" in edits and edits["pattern"] is None:
            raise ActionError("invalid_input", "A rule needs a word or phrase to match")
        if "subcategory" in edits and "category" not in edits:
            # A subcategory only means something under its category; set both.
            edits["category"] = current["category"]
        _keep_under(edits, current, change)
        with category_refusals():
            rule = update_user_rule(conn, inp.rule_id, edits)
        if set(edits) == {"enabled"}:
            change.summary = f"Switched {'on' if rule['enabled'] else 'off'} the rule for {in_summary(rule['pattern'])}"
        else:
            change.summary = f"Changed the rule for {in_summary(current['pattern'])}"
        return _Rule(rule_id=inp.rule_id)


@action(name="delete_rule", effect="write", summary="Delete a rule; what it already labelled keeps its label",
        tier="change", destructive=True, idempotent=True, always=True)
class DeleteRule:
    class Input(ActionInput):
        rule_id: str = Field(description="A rule's id, from list_rules")

    Output = _Rule

    @staticmethod
    def apply(conn, inp, change) -> _Rule:
        pattern = _rule(conn, inp.rule_id)["pattern"]
        delete_user_rule(conn, inp.rule_id)
        change.summary = f"Deleted the rule for {in_summary(pattern)}"
        return _Rule(rule_id=inp.rule_id)


@action(name="apply_rule", effect="write", summary="Label the transactions a rule matches today",
        tier="change", destructive=False, idempotent=True)
class ApplyRule:
    class Input(ActionInput):
        rule_id: str
        skip_transaction_ids: list[str] = []  # matches to leave as they are

    class Output(BaseModel):
        relabeled: int
        labeled: int
        protected: int
        unchanged: int
        transaction_ids: list[str]
        reevaluation_failed: bool = False

    class AgentInput(ActionInput):
        rule_id: str = Field(description="A rule's id, from list_rules")

    @staticmethod
    def from_agent(conn, inp) -> ApplyRule.Input:
        return ApplyRule.Input(rule_id=inp.rule_id)

    @staticmethod
    def leave_out(inp: ApplyRule.Input, ids: set[str]) -> ApplyRule.Input:
        return inp.model_copy(update={"skip_transaction_ids": sorted({*inp.skip_transaction_ids, *ids})})

    @staticmethod
    def apply(conn, inp, change) -> ApplyRule.Output:
        rule = _rule(conn, inp.rule_id)
        skip = set(inp.skip_transaction_ids)
        matched = [t for t in matching_ids(conn, rule["pattern"]) if t not in skip]
        with bulk_guard(conn, change, matched):
            result = apply_rule_to_existing(conn, rule, skip=skip)
        touched = result["transaction_ids"]
        change.summary = f"Applied the rule for {in_summary(rule['pattern'])} to {count(len(touched), 'transaction')}"
        return ApplyRule.Output(**result)

    @staticmethod
    def follow_up(conn, inp, out, change) -> None:
        """Embed the new labels so they serve as evidence, then let them decide again the
        machine labels they could change. The latter is part of this change.

        A caller that will not wait for the embedding model still has to be told when
        deciding again fails, so it is done once now, and again once the labels are
        embedded, which finds what only their neighbours can."""
        if not out.transaction_ids:
            return

        def decide(own) -> None:
            from finance_copilot.pipeline.annotate import (
                reevaluate_after_teaching,
                reevaluation_candidates,
            )

            if change.quiet:
                return
            left_out = change.left_out | set(inp.skip_transaction_ids)
            candidates = [c for c in reevaluation_candidates(own, out.transaction_ids) if c not in left_out]
            reevaluate_after_teaching(own, out.transaction_ids, candidates, change.extend)

        def embed(own) -> None:
            from finance_copilot.pipeline.embed import embed_transactions

            embed_transactions(own, out.transaction_ids)

        def learn(own) -> None:
            embed(own)
            _twice(own, change, lambda: decide(own))

        if deferring():
            out.reevaluation_failed = not _twice(conn, change, lambda: decide(conn))
            later(conn, learn)
        else:
            embed(conn)
            out.reevaluation_failed = not _twice(conn, change, lambda: decide(conn))

    @staticmethod
    def after_undo(conn, undone) -> None:
        from finance_copilot.pipeline.annotate import reevaluate_after_undo

        _say_decided(conn, undone, lambda own: reevaluate_after_undo(
            own, undone.taught, undone.since, undone.transactions))


def _policy(conn, policy_id: str) -> dict:
    policy = get_policy(conn, policy_id)
    if policy is None:
        raise ActionError("not_found", "Policy not found")
    return policy


def _decide_again(conn, change) -> list[dict]:
    """Decide again what the policy change affects, as part of it."""
    from finance_copilot.pipeline.annotate import reevaluate_after_policy_change

    with write_transaction(conn), change.extend(conn):
        return reevaluate_after_policy_change(conn)


def _say_decided(conn, undone, decide) -> None:
    """Run `decide` after an undo and put what it categorised into the answer."""
    try:
        undone.extra["reevaluated"] = decide(conn)
        undone.extra["reevaluation_failed"] = False
    except Exception:
        logger.exception("deciding again after undoing change %s failed", undone.change_id)
        conn.rollback()
        undone.extra.update(reevaluated=[], reevaluation_failed=True)


def _decide_after_undo(conn, undone) -> None:
    """Payments that arrived since may rest on the policies as they were: those a policy
    sorted, and those still waiting. What the undo itself put back stays as it was."""
    from finance_copilot import changes
    from finance_copilot.pipeline.annotate import reevaluate_machine_labels

    waiting = [r[0] for r in conn.execute(
        "SELECT t.id FROM transactions t LEFT JOIN annotations a ON a.transaction_id = t.id "
        "WHERE (a.id IS NULL OR a.source = 'policy' OR a.confidence < ?) "
        "AND t.id NOT IN (SELECT value FROM json_each(?))",
        (get_confidence_threshold(conn), json.dumps(undone.transactions)),
    )]
    with write_transaction(conn), changes.carrying(conn):
        return reevaluate_machine_labels(conn, waiting, reason="policy", retrieval=False)


def _after_policy_undo(conn, undone) -> None:
    _say_decided(conn, undone, lambda own: _decide_after_undo(own, undone))


class _Decided(BaseModel):
    policy_id: str
    resolved: int = 0  # transactions waiting for review that are sorted now
    reevaluation_failed: bool = False


@action(name="create_policy", effect="write", summary="Sort every small payment to a person the same way",
        tier="change", destructive=False, idempotent=True)
class CreatePolicy:
    class Input(ActionInput):
        kind: Literal["small_personal_payment"] = Field(
            SMALL_PERSONAL_PAYMENT, description="The only kind there is: small payments to people")
        max_amount: float = Field(gt=0, description="The largest payment in rupees it sorts")
        category: str = Field(description="The category name, from list_categories")
        subcategory: str | None = Field(None, description="A subcategory name under that category")

    Output = _Decided
    after_undo = staticmethod(_after_policy_undo)

    @staticmethod
    def apply(conn, inp, change) -> _Decided:
        with category_refusals():
            policy = create_policy(conn, inp.kind, inp.max_amount, inp.category, inp.subcategory)
        if conn.execute(
            "SELECT 1 FROM review_policies p JOIN review_policies n ON n.id = ? WHERE p.id != n.id AND "
            "p.kind = n.kind AND p.max_amount = n.max_amount AND p.category_id IS n.category_id AND "
            "p.subcategory_id IS n.subcategory_id", (policy["id"],),
        ).fetchone():
            raise ActionError(
                "conflict", "There is already a rule for small payments up to that amount with that category.")
        change.summary = f"Added the rule for small payments to people, filed under {in_summary(policy['category'])}"
        return _Decided(policy_id=policy["id"])

    @staticmethod
    def follow_up(conn, inp, out, change) -> None:
        def decide() -> None:
            out.resolved = sum(c["resolved"] for c in _decide_again(conn, change))

        out.reevaluation_failed = not _twice(conn, change, decide)


@action(name="update_policy", effect="write", summary="Change the rule for small payments to people",
        tier="change", destructive=False, idempotent=True)
class UpdatePolicy:
    unclearable = {"category": "The rule needs a category."}

    class Input(PatchInput):
        policy_id: str = Field(description="Its id: the small_payments row of list_rules")
        max_amount: float | None = Field(default=None, gt=0, description="The largest payment in rupees it sorts")
        category: str | None = Field(None, description="The new category name, sent with its subcategory")
        subcategory: str | None = Field(None, description="The new subcategory name")
        enabled: bool | None = Field(None, description="false switches it off")

    Output = _Decided
    after_undo = staticmethod(_after_policy_undo)

    @staticmethod
    def apply(conn, inp, change) -> _Decided:
        edits = sent(inp, "policy_id")
        if "subcategory" in edits and "category" not in edits:
            raise ActionError("invalid_input", "Send the category with its subcategory")
        for field in ("max_amount", "enabled"):
            if field in edits and edits[field] is None:
                raise ActionError("invalid_input", f"{field} cannot be empty")
        _keep_under(edits, _policy(conn, inp.policy_id), change)
        with category_refusals():
            policy = update_policy(conn, inp.policy_id, edits)
        if set(edits) == {"enabled"}:
            change.summary = f"Switched {'on' if policy['enabled'] else 'off'} the rule for small payments to people"
        else:
            change.summary = "Changed the rule for small payments to people"
        return _Decided(policy_id=inp.policy_id)

    follow_up = CreatePolicy.follow_up


class _Returned(BaseModel):
    policy_id: str
    returned_to_review: int = 0
    reevaluation_failed: bool = False


@action(name="delete_policy", effect="write", summary="Delete the rule for small payments to people",
        tier="change", destructive=True, idempotent=True)
class DeletePolicy:
    class Input(ActionInput):
        policy_id: str = Field(description="Its id: the small_payments row of list_rules")

    Output = _Returned
    after_undo = staticmethod(_after_policy_undo)

    @staticmethod
    def apply(conn, inp, change) -> _Returned:
        _policy(conn, inp.policy_id)
        delete_policy(conn, inp.policy_id)
        change.summary = "Deleted the rule for small payments to people"
        return _Returned(policy_id=inp.policy_id)

    @staticmethod
    def follow_up(conn, inp, out, change) -> None:
        def decide() -> None:
            out.returned_to_review = sum(not c["resolved"] for c in _decide_again(conn, change))

        out.reevaluation_failed = not _twice(conn, change, decide)
