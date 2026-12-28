"""Auto-annotation pipeline: rules → RAG direct → RAG prompted → plain LLM."""
from __future__ import annotations

import difflib
import json
import logging
import sqlite3
from collections import Counter
from collections.abc import Callable
from contextlib import AbstractContextManager, nullcontext
from dataclasses import dataclass

import httpx

from finance_copilot import changes
from finance_copilot.config import settings
from finance_copilot.db.connection import write_transaction
from finance_copilot.db.queries.annotations import (
    count_in_review_queue,
    demote_machine_annotation,
    insert_annotation,
    replace_machine_annotation,
)
from finance_copilot.db.queries.app_settings import get_confidence_threshold
from finance_copilot.db.queries.categories import get_category_names_flat
from finance_copilot.db.queries.common import TEACHES_SQL, dump_string_list, parse_string_list
from finance_copilot.db.queries.embeddings import find_similar, stored_embedding
from finance_copilot.db.queries.learned_rules import (
    LabelStats,
    answers_about,
    is_suppressed,
    label_stats,
    lookup_learned_rule,
    verified_labels,
)
from finance_copilot.db.queries.months import (
    OUTSIDE_CLOSED_MONTHS_SQL,
    closed_months,
    ids_touching_closed,
)
from finance_copilot.db.queries.people import (
    is_self_relationship,
    list_people,
    person_token_matches,
    relationship_category,
)
from finance_copilot.db.queries.review_policies import (
    annotation_for_policy,
    list_policies,
    match_policy,
)
from finance_copilot.db.queries.transactions import list_transactions
from finance_copilot.db.queries.user_rules import annotation_for as user_rule_annotation
from finance_copilot.db.queries.user_rules import list_user_rules, match_user_rule
from finance_copilot.models.annotation import (
    Annotation,
    AnnotationCreate,
    AutoAnnotateResult,
    ReasoningTrace,
    TraceExample,
    TraceNeighbour,
)
from finance_copilot.models.transaction import TxnRow
from finance_copilot.pipeline.calibration import get_calibrated_dampening
from finance_copilot.pipeline.counterparty import (
    CounterpartyPrior,
    counterparty_prior,
)
from finance_copilot.pipeline.embed import (
    EmbeddingsUnavailable,
    build_embed_text,
    get_embedding_single,
)
from finance_copilot.pipeline.llm import (
    LLMRequestRejected,
    LLMTimeout,
    LLMUnavailableError,
    annotate_transaction_llm,
    annotate_transaction_llm_with_examples,
    top_level_categories,
)
from finance_copilot.pipeline.merchant_catalog import only_a_payment_app
from finance_copilot.pipeline.rules import RULE_CONFIDENCE, apply_rules
from finance_copilot.pipeline.sources import GUESS_SOURCES, MACHINE_SOURCES, VERIFIED_SOURCES
from finance_copilot.pipeline.sources import TRUSTED_SOURCES as _TRUSTED_SOURCES

logger = logging.getLogger(__name__)

# What puts a block's writes into a change (Change.extend, changes.carrying).
_Recording = Callable[[sqlite3.Connection], AbstractContextManager[None]]


def _normalize_category(category: str, category_list: list[str]) -> str:
    """Validate an LLM-returned category against the taxonomy.

    The JSON-schema enum should already constrain it, but small models can still
    slip (and older Ollama versions ignore enums), so: exact match → fuzzy match
    → 'Uncategorized'.
    """
    valid = top_level_categories(category_list)
    if not valid or category in valid:
        return category

    lower = category.strip().lower()
    for v in valid:
        if v.lower() == lower:
            return v

    # Unambiguous substring (e.g. 'Food' → 'Food & Dining')
    containing = [v for v in valid if lower in v.lower() or v.lower() in lower]
    if len(containing) == 1:
        logger.warning("category normalized | %r → %r", category, containing[0])
        return containing[0]

    close = difflib.get_close_matches(category, valid, n=1, cutoff=0.6)
    if close:
        logger.warning("category normalized | %r → %r", category, close[0])
        return close[0]
    logger.warning("category invalid | %r → 'Uncategorized'", category)
    return "Uncategorized"


def _normalize_subcategory(
    category: str, subcategory: str | None, category_list: list[str]
) -> str | None:
    """Validate an LLM-returned subcategory against the taxonomy for its category.

    The JSON schema only constrains the top-level category; subcategory is free
    text, so a small model can invent one. Exact/case-insensitive match → keep;
    otherwise drop to None rather than persist a label outside the taxonomy.
    """
    if not subcategory:
        return None
    prefix = f"{category} > "
    valid = [c[len(prefix):] for c in category_list if c.startswith(prefix)]
    if subcategory in valid:
        return subcategory
    lower = subcategory.strip().lower()
    for v in valid:
        if v.lower() == lower:
            return v
    logger.warning("subcategory invalid | %r not under %r → None", subcategory, category)
    return None


def _threshold_snapshot(*names: str) -> dict[str, float]:
    """Snapshot current settings values into a trace, keyed by setting name.

    Traces are read long after settings change, so every measured value in a
    trace carries the threshold it was compared against at annotation time.
    """
    return {n: float(getattr(settings, n)) for n in names}


def _llm_telemetry_fields(llm_result) -> dict:
    """Extract call-telemetry trace fields from an LLM result.

    getattr with defaults so a plain AnnotationResponse (tests, older callers)
    works as well as the telemetry-carrying AnnotationResult.
    """
    return {
        "llm_model": getattr(llm_result, "model_name", None),
        "prompt_tokens": getattr(llm_result, "prompt_tokens", None),
        "prompt_truncated": getattr(llm_result, "prompt_truncated", None),
        "verbalized_confidence": getattr(llm_result, "verbalized_confidence", None),
        "logprob_confidence": getattr(llm_result, "logprob_confidence", None),
    }


def _match_known_person(
    txn: TxnRow, known_people: list[tuple[str, str, str | None]]
) -> AnnotationCreate | None:
    """Return a Transfers annotation if the transaction matches a known person.

    known_people is a list of (display_name, match_token, relationship) where
    match_token is the person's UPI handle or a name fragment, already lowercased,
    and relationship drives the subcategory: family relationships (dad/mom/…) map
    to Transfers › Family, everything else (including unlabelled) to Peer Transfer.
    Matching semantics live in people.person_token_matches.
    """
    vpa = None
    upi_meta = txn.get("upi_meta")
    if upi_meta:
        try:
            meta = json.loads(upi_meta) if isinstance(upi_meta, str) else upi_meta
            vpa = (meta.get("vpa") or "").lower() or None
        except (json.JSONDecodeError, AttributeError):
            pass

    desc = (txn.get("raw_description") or "").lower()
    counterparty_key = txn["counterparty_key"]
    for name, token, relationship in known_people:
        if person_token_matches(token, vpa, counterparty_key, desc):
            category, subcategory = relationship_category(relationship)
            if is_self_relationship(relationship):
                tags = ["transfer", "self"]
            elif subcategory == "Family":
                tags = ["transfer", "family"]
            else:
                tags = ["transfer", "peer"]
            return AnnotationCreate(
                transaction_id=txn["id"],
                merchant=name,
                category=category,
                subcategory=subcategory,
                tags=tags,
                confidence=0.95,
                source="rule",
            )
    return None


def settled_before_learning(conn: sqlite3.Connection, txn: TxnRow) -> bool:
    """Whether a rule of the user's or a known person decides this transaction, so that
    what was learned about its payee is never asked."""
    stage = load_stage_context(conn)
    return (match_user_rule(stage.user_rules, txn) is not None
            or _match_known_person(txn, stage.known_people) is not None)


def rule_annotation(
    conn: sqlite3.Connection,
    txn: TxnRow,
    known_people: list[tuple[str, str, str | None]],
    user_rules: list[dict] | None = None,
    policies: list[dict] | None = None,
    *,
    as_of: str | None,
) -> tuple[AnnotationCreate | None, ReasoningTrace | None]:
    """Stage 1: the user's own rules, then known-person match or keyword rule,
    with the person-history gate, then learned merchant memory, then the user's
    review policies (e.g. small payments to unknown people).

    as_of bounds the user's label history consulted (learned rules, the person
    gate): the transaction's date when the eval replays it, None in the app, where
    everything known now counts.

    User-authored rules go first: what the user wrote on purpose beats every
    built-in heuristic. `user_rules` is loaded once per run by auto_annotate;
    left as None it is read here.

    The person rule labels by *mechanism* (a payment to a known person →
    Transfers) but humans label by *purpose* (the same payment can be
    Entertainment or Food when it settles a shared expense) - on the golden eval
    it was wrong 10/49 times. When the person's own history says their payments
    are dominated by a non-Transfers category, drop confidence below the review
    threshold so a human decides; cold-start (no history) and genuine
    transfer-dominant contacts keep the 0.95 fast path.
    """
    if user_rules is None:
        user_rules = list_user_rules(conn, enabled_only=True)
    user_rule = match_user_rule(user_rules, txn)
    if user_rule is not None:
        ann = user_rule_annotation(user_rule, txn)
        trace = ReasoningTrace(
            stage="user_rule",
            final_confidence=ann.confidence,
            matched_rule=f'your rule "{user_rule["pattern"]}"',
        )
        return ann, trace

    person_result = _match_known_person(txn, known_people)
    result = person_result or apply_rules(txn)

    # Stage 1.5 - learned merchant memory. Only when no person rule fired: a
    # counterparty the user has answered for (one answer is enough while they all agree)
    # gets a deterministic label with no embedding/LLM call. A keyword rule gives way to
    # it, a certain one only to answers that all agree (learned_rules._over_built_in).
    if person_result is None and settings.learned_rule_enabled:
        learned = lookup_learned_rule(
            conn, txn["counterparty_key"], txn["debit_credit"],
            before_txn_date=as_of, exclude_transaction_id=txn["id"], txn=txn,
        ) if txn["counterparty_key"] else None
        # What a certain rule says already stays that rule's.
        repeats = learned is not None and result is not None and result.confidence >= RULE_CONFIDENCE \
            and learned.category == result.category and learned.subcategory in (None, result.subcategory)
        if learned is not None and not repeats:
            logger.info(
                "learned_rule | txn=%s  → %s/%s  support=%d/%d purity=%.2f",
                txn["id"], learned.category, learned.subcategory,
                learned.support, learned.total, learned.purity,
            )
            ann = AnnotationCreate(
                transaction_id=txn["id"],
                merchant=learned.merchant,
                category=learned.category,
                subcategory=learned.subcategory,
                tags=learned.tags,
                confidence=settings.learned_rule_confidence,
                source="learned_rule",
            )
            trace = ReasoningTrace(
                stage="learned_rule",
                final_confidence=ann.confidence,
                matched_rule=f"{learned.counterparty_key} ({learned.support}/{learned.total} verified, purity {learned.purity})",
                thresholds=_threshold_snapshot(
                    "learned_rule_min_support", "learned_rule_purity",
                    "learned_rule_confidence", "confidence_threshold",
                ),
                skips=["rule: no person/keyword match" if result is None else "rule: gave way to what you taught"],
            )
            return ann, trace

    # Stage 1.6 - review policies: the user's standing answer for a class of
    # transactions no rule or history settles. Before any model runs.
    if result is None:
        if policies is None:
            policies = list_policies(conn, enabled_only=True)
        policy = match_policy(conn, policies, txn, as_of=as_of)
        if policy is not None:
            ann = annotation_for_policy(policy, txn)
            label = f"{policy['category']} > {policy['subcategory']}" if policy["subcategory"] else policy["category"]
            trace = ReasoningTrace(
                stage="policy",
                final_confidence=ann.confidence,
                matched_rule=f"your rule for small payments: up to {policy['max_amount']:,.0f} to people -> {label}",
                skips=["rule: no person/keyword match", "learned_rule: no established rule"],
            )
            return ann, trace

    if result is None:
        return None, None

    caps: list[str] = []
    prior = None
    if person_result is not None:
        prior = counterparty_prior(conn, txn, as_of=as_of)
        if prior.established and prior.category != result.category:
            result.confidence = min(result.confidence, settings.rag_defer_confidence_cap)
            caps.append("person_history_disagrees")
            logger.info(
                "rule person gate | txn=%s  %s → review  prior=%s (n=%d p=%.2f)",
                txn["id"], result.merchant, prior.category,
                prior.n_prior, prior.probability,
            )
    trace = ReasoningTrace(
        stage="rule",
        final_confidence=result.confidence,
        matched_rule=result.merchant or result.category,
        caps_applied=caps,
        counterparty_prior_category=prior.category if prior is not None and prior.established else None,
        counterparty_prior_probability=prior.probability if prior is not None and prior.established else None,
        counterparty_prior_n=prior.n_prior if prior is not None and prior.established else None,
        counterparty_prior_effect="tighten" if caps else "neutral",
        thresholds=_threshold_snapshot(
            "confidence_threshold", "rag_defer_confidence_cap",
            "counterparty_min_observations", "counterparty_dominance_floor",
        ),
    )
    return result, trace


# Provider-level failures in a row (rejected requests, exhausted rate limits,
# unexpected errors) after which a prompt stage counts as broken rather than
# unlucky: a misconfigured endpoint fails every request the same way.
_MAX_CONSECUTIVE_LLM_FAILURES = 5
# Timed-out rows in a row after which a stage counts as hung (or far too slow
# for llm_timeout_s). Lower than the above because each one costs the whole
# per-call budget; one slow row on its own is tolerated.
_MAX_CONSECUTIVE_LLM_TIMEOUTS = 2
# Embedding failures in a row (timeouts, 5xx) before retrieval is switched off
# for the run. A refused connection or a configured-off provider switches it
# off at once: those can't heal mid-run.
_MAX_CONSECUTIVE_EMBED_FAILURES = 2
# The plain-prompt LLM stage: the pipeline's last resort, so a streak there
# switches the LLM off for the run.
PLAIN_LLM_STAGE = "llm"


@dataclass
class _Streak:
    failures: int = 0
    timeouts: int = 0


class RunGuard:
    """Per-run circuit breakers for a run's two external dependencies.

    Paying the full timeout and retry budget again for every remaining row
    would turn a stopped, hung or misconfigured provider into an hours-long
    run, so each dependency is switched off for the rest of the run once it
    has shown it can't serve. Only provider-level signals count:

    - LLM: off for the run at once on LLMUnavailableError (the client raises
      it only after its own retries). Per prompt stage, after
      _MAX_CONSECUTIVE_LLM_TIMEOUTS timeouts in a row or
      _MAX_CONSECUTIVE_LLM_FAILURES provider failures in a row: that switches
      off the rag_prompted stage alone (rows fall through to the plain
      prompt), or the LLM for the run when it's the plain stage.
      A bad answer (the model replied, but not usable JSON) fails only its
      row and counts as a reply: it says the provider is up, and the per-call
      budget already caps what it costs. That is the same as before the
      breaker existed, never slower.
    - Embeddings: at once when the provider is configured off or refuses the
      connection, else after _MAX_CONSECUTIVE_EMBED_FAILURES failures in a row.
      Rows then skip retrieval and go to the plain LLM.

    llm_error / stage_error / embed_error say why, for the UI; a breaker that
    tripped on the last rows and skipped nothing isn't reported (it changed
    nothing, and an error over a labelled run would only mislead).
    """

    def __init__(self) -> None:
        self.llm_error: str | None = None
        self.embed_error: str | None = None
        self.embeddings_off = False
        self.stages_off: dict[str, str] = {}  # stage -> why it went off
        self._streaks: dict[str, _Streak] = {}
        self._embed_failures = 0
        self._llm_unreachable = False  # tripped on LLMUnavailableError
        self._skipped_after_trip = 0  # calls the LLM-wide breaker stopped
        self._skipped_by_stage: dict[str, int] = {}  # calls a stage breaker stopped

    @property
    def reported_llm_error(self) -> str | None:
        """llm_error, if the user needs it: the provider was unreachable, or a
        streak switched the LLM off and that cost later rows their call."""
        if self.llm_error is not None and (self._llm_unreachable or self._skipped_after_trip):
            return self.llm_error
        return None

    def reported_stage_error(self, stage: str) -> str | None:
        """Why a stage went off, if that cost later rows their call there."""
        return self.stages_off.get(stage) if self._skipped_by_stage.get(stage) else None

    def embed(self, text: str) -> list[float]:
        """Embedding for text. Raises on failure, and once switched off without calling."""
        if self.embeddings_off:
            raise EmbeddingsUnavailable(f"off for this run: {self.embed_error or 'not configured'}")
        try:
            vec = get_embedding_single(text)
        except EmbeddingsUnavailable:
            self.embeddings_off = True  # configured off: not an error
            raise
        except Exception as e:
            self._embed_failures += 1
            permanent = isinstance(e, (httpx.ConnectError, httpx.InvalidURL, httpx.UnsupportedProtocol))
            if permanent or self._embed_failures >= _MAX_CONSECUTIVE_EMBED_FAILURES:
                self.embeddings_off = True
                self.embed_error = f"{type(e).__name__}: {e}"
                logger.warning(
                    "embeddings unavailable, skipping retrieval for the rest of this run | %s",
                    self.embed_error,
                )
            raise
        self._embed_failures = 0
        return vec

    def skip_reason(self, stage: str = PLAIN_LLM_STAGE) -> str | None:
        """Why a call at this stage won't be made (and record the skip), or None."""
        if self.llm_error is not None:
            self._skipped_after_trip += 1
            return self.llm_error
        if stage in self.stages_off:
            self._skipped_by_stage[stage] = self._skipped_by_stage.get(stage, 0) + 1
            return self.stages_off[stage]
        return None

    def llm(self, fn, *args, stage: str = PLAIN_LLM_STAGE, **kwargs):
        """fn(*args, **kwargs), or None when it fails or the breaker is open.

        stage names the prompt this call belongs to. Streaks are counted per
        stage, so one row failing in both rag_prompted and then the plain
        fallback counts once in each, and a prompt that only fails at one
        stage (few-shot examples pushing it past a context window) switches
        off only that stage: its rows still fall through to the plain prompt.
        """
        if settings.llm_provider == "none" or self.skip_reason(stage) is not None:
            return None
        streak = self._streaks.setdefault(stage, _Streak())
        try:
            result = fn(*args, **kwargs)
        except LLMUnavailableError as e:
            self._llm_unreachable = True
            self._trip(str(e))
            return None
        except LLMTimeout as e:
            streak.timeouts += 1
            streak.failures += 1
            if streak.timeouts >= _MAX_CONSECUTIVE_LLM_TIMEOUTS:
                return self._stage_off(
                    stage,
                    f"the model timed out on {streak.timeouts} requests in a row ({e}); if this "
                    "machine is just slow, start the app with LLM_TIMEOUT_S set higher (seconds)",
                )
            reason = str(e)
        except Exception as e:
            # A rejected request or rate limit (LLMRequestRejected), or anything
            # unexpected (a bad character in the API key, a non-UTF-8 body):
            # fails the row, never the job; a streak of them trips the stage.
            if not isinstance(e, LLMRequestRejected):
                logger.warning("llm call raised unexpectedly", exc_info=True)
            streak.timeouts = 0
            streak.failures += 1
            reason = f"{e}" if isinstance(e, LLMRequestRejected) else f"{type(e).__name__}: {e}"
        else:
            # The provider replied. Even an unusable answer says it's up, so it
            # ends both streaks; the row itself just fails.
            streak.failures = streak.timeouts = 0
            if result is None:
                logger.warning("llm %s gave an unusable answer (this row only)", stage)
            return result
        logger.warning("llm %s call failed (%d in a row) | %s", stage, streak.failures, reason)
        if streak.failures >= _MAX_CONSECUTIVE_LLM_FAILURES:
            return self._stage_off(stage, f"{streak.failures} requests in a row failed; last: {reason}")
        return None

    def _stage_off(self, stage: str, reason: str) -> None:
        if stage == PLAIN_LLM_STAGE:  # the last resort: nothing left to fall back to
            self._trip(reason)
        else:
            self.stages_off[stage] = reason
            logger.warning(
                "llm %s off for the rest of this run, rows fall through to the plain prompt | %s",
                stage, reason,
            )
        return None

    def _trip(self, error: str) -> None:
        self.llm_error = error
        logger.error("LLM provider unavailable, skipping the LLM for the rest of this run | %s", error)


def auto_annotate(
    conn: sqlite3.Connection,
    statement_id: str | None = None,
    transaction_ids: list[str] | None = None,
    progress_cb=None,
) -> AutoAnnotateResult:
    """Run the full auto-annotation pipeline on unannotated transactions.

    Stage 1 - rules:        keyword/merchant match → source=rule
    Stage 2 - rag_direct:   cosine similarity >= threshold → copy annotation → source=rag_direct
    Stage 3 - rag_prompted: cosine similarity found but below threshold → LLM with examples → source=rag_prompted
    Stage 4 - llm:          no similar found or embedding unavailable → plain LLM → source=llm

    progress_cb(processed, total), when given, is called after each transaction
    so callers (e.g. background jobs) can report progress.
    """
    logger.info("auto_annotate start | statement_id=%s", statement_id)

    all_txns = list_transactions(conn, statement_id=statement_id)
    unannotated = list_transactions(conn, statement_id=statement_id, unannotated=True)
    if transaction_ids:
        id_set = set(transaction_ids)
        all_txns = [t for t in all_txns if t["id"] in id_set]
        unannotated = [t for t in unannotated if t["id"] in id_set]
    # Payments in a closed month are never sorted by a job (a closed month holds none
    # unsorted; this keeps a stray one from failing the whole run on the lock).
    closed = closed_months(conn)
    all_txns = [t for t in all_txns if str(t["txn_date"])[:7] not in closed]
    unannotated = [t for t in unannotated if str(t["txn_date"])[:7] not in closed]
    already_annotated_count = len(all_txns) - len(unannotated)

    logger.info(
        "txn counts | total=%d  unannotated=%d  already_annotated=%d",
        len(all_txns), len(unannotated), already_annotated_count,
    )

    rule_matched = 0
    learned_rule_annotated = 0
    rag_direct_annotated = 0
    rag_prompted_annotated = 0
    llm_annotated = 0
    llm_failed = 0
    decided_ids: list[str] = []

    # Commit in small batches: cheap enough to keep progress on a crash, without
    # paying a WAL sync per annotation.
    _COMMIT_EVERY = 10
    uncommitted = 0

    def _persist(ann_create: AnnotationCreate, trace: ReasoningTrace | None = None) -> None:
        nonlocal uncommitted
        # Always store the reasoning trace - dev mode only gates whether the
        # API/UI surface it, so flipping it on later explains past decisions too.
        reasoning = trace.model_dump_json() if trace is not None else None
        annotation = Annotation(
            transaction_id=ann_create.transaction_id,
            merchant=ann_create.merchant,
            category=ann_create.category,
            subcategory=ann_create.subcategory,
            tags=dump_string_list(ann_create.tags),
            confidence=ann_create.confidence,
            source=ann_create.source,
            reasoning=reasoning,
        )
        insert_annotation(conn, annotation)
        decided_ids.append(ann_create.transaction_id)
        uncommitted += 1
        if uncommitted >= _COMMIT_EVERY:
            conn.commit()
            uncommitted = 0

    def _release_write_lock() -> None:
        # Call before anything slow and external (embedding, LLM). An open write
        # transaction holds SQLite's single write lock, so every other writer
        # (a manual label, the job's own status row, Teach me) would wait out
        # busy_timeout and fail with "database is locked" behind a model call.
        nonlocal uncommitted
        if conn.in_transaction:
            conn.commit()
        uncommitted = 0

    guard = RunGuard()

    stage = load_stage_context(conn)
    known_people = stage.known_people

    # A transaction counts as processed once its final outcome is decided
    # (annotated or failed) - stage-1 misses are still pending.
    total = len(unannotated)
    processed = 0

    def _tick() -> None:
        nonlocal processed
        processed += 1
        if progress_cb is not None:
            progress_cb(processed, total)

    def _heartbeat() -> None:
        # A row that falls through a slow stage (an embedding or LLM call that
        # failed) isn't processed yet but still proves the worker is alive.
        # The reaper already skips live workers (api/live_jobs.py); this keeps
        # updated_at fresh as a backstop to that.
        if progress_cb is not None:
            progress_cb(processed, total)

    # Routing trail per txn: why each earlier stage fell through, carried into
    # whichever stage finally decides so its trace explains the whole path.
    rag_ctx_by_txn: dict[str, dict] = {}

    # --- Stage 1: Rule pass ---
    logger.info("stage 1 | rules | %d txns", len(unannotated))
    needs_rag: list[dict] = []
    for txn in unannotated:
        result, trace = rule_annotation(
            conn, txn, known_people, stage.user_rules, stage.policies, as_of=None
        )
        if result is not None:
            _persist(result, trace)
            _tick()
            if result.source == "learned_rule":
                learned_rule_annotated += 1
            else:
                rule_matched += 1
            logger.debug(
                "rule match | txn=%s  desc=%r  → category=%s/%s  conf=%.2f  source=%s",
                txn["id"], txn["raw_description"], result.category, result.subcategory,
                result.confidence, result.source,
            )
        else:
            rag_ctx_by_txn[txn["id"]] = {
                "skips": [
                    "rule: no person/keyword match",
                    "learned_rule: no established rule"
                    if settings.learned_rule_enabled else "learned_rule: disabled",
                ],
                "embed_text": None,
            }
            needs_rag.append(txn)

    # --- Stages 2 + 3: RAG passes ---
    logger.info("stage 1 done | rule_matched=%d  needs_rag=%d", rule_matched, len(needs_rag))
    needs_llm: list[dict] = []
    category_list = stage.category_list
    if needs_rag:
        logger.info("stage 2+3 | rag | %d txns", len(needs_rag))
        for txn in needs_rag:
            _release_write_lock()
            rag_result, rag_trace = _try_rag_annotation(
                conn, txn, category_list, ctx=rag_ctx_by_txn[txn["id"]],
                as_of=None, guard=guard,
            )
            if rag_result is not None:
                _persist(rag_result, rag_trace)
                _tick()
                if rag_result.source == "rag_direct":
                    rag_direct_annotated += 1
                else:
                    rag_prompted_annotated += 1
            else:
                needs_llm.append(txn)
                _heartbeat()

    # --- Stage 4: Plain LLM pass ---
    logger.info(
        "stage 2+3 done | rag_direct=%d  rag_prompted=%d  needs_llm=%d",
        rag_direct_annotated, rag_prompted_annotated, len(needs_llm),
    )
    if needs_llm:
        logger.info("stage 4 | llm | %d txns", len(needs_llm))
        # Rows whose few-shot call already failed go last (a stable sort keeps
        # the rest in order). This stage only sees rows earlier stages couldn't
        # label, so slow rows that were far apart in the run would otherwise
        # sit next to each other here and trip the timeout streak ahead of
        # fresh rows that never got a try.
        needs_llm.sort(key=lambda t: bool(rag_ctx_by_txn.get(t["id"], {}).get("rag_llm_failed")))
        # Recurring transactions share normalized descriptions - call the LLM once
        # per (description, direction) and reuse the result within this run.
        llm_cache: dict = {}
        for txn in needs_llm:
            logger.debug("llm | txn=%s  desc=%r  amount=%.2f", txn["id"], txn["raw_description"], txn["amount"])
            cache_key = (
                (txn.get("raw_description") or "").strip().lower(),
                txn.get("debit_credit") or "",
            )
            llm_result = llm_cache.get(cache_key)
            if llm_result is None:
                _release_write_lock()
                llm_result = guard.llm(annotate_transaction_llm, txn, category_list)
                if llm_result is not None and cache_key[0]:
                    llm_cache[cache_key] = llm_result
            elif llm_result is not None:
                logger.debug("llm cache hit | txn=%s", txn["id"])
            if llm_result is not None:
                category = _normalize_category(llm_result.category, category_list)
                dampening = get_calibrated_dampening(conn, "llm", category)
                ann = AnnotationCreate(
                    transaction_id=txn["id"],
                    merchant=llm_result.merchant,
                    category=category,
                    subcategory=_normalize_subcategory(category, llm_result.subcategory, category_list),
                    tags=llm_result.tags,
                    confidence=round(llm_result.confidence * dampening, 4),
                    source="llm",
                )
                ctx = rag_ctx_by_txn.get(txn["id"], {})
                trace = ReasoningTrace(
                    stage="llm",
                    final_confidence=ann.confidence,
                    llm_reasoning=llm_result.reasoning,
                    raw_confidence=llm_result.confidence,
                    dampening_factor=round(dampening, 4),
                    calibration_bucket=f"llm/{category}",
                    thresholds=_threshold_snapshot("confidence_threshold"),
                    skips=ctx.get("skips", []),
                    embed_text=ctx.get("embed_text"),
                    **_llm_telemetry_fields(llm_result),
                )
                _apply_fact_gate(conn, txn, ann, trace, None)
                _persist(ann, trace)
                llm_annotated += 1
                logger.debug(
                    "llm result | txn=%s  → %s/%s  merchant=%r  raw_conf=%.2f  dampened_conf=%.4f",
                    txn["id"], llm_result.category, llm_result.subcategory, llm_result.merchant,
                    llm_result.confidence, ann.confidence,
                )
            else:
                llm_failed += 1
                logger.warning("llm failed | txn=%s  desc=%r", txn["id"], txn["raw_description"])
            _tick()

    conn.commit()  # flush the final partial batch
    # What this run decided but still needs the person: asked of the review
    # queue's own condition, with the bar the user set, so a guess below it and
    # a confident "Uncategorized" both count and nothing else does.
    low_confidence = count_in_review_queue(conn, get_confidence_threshold(conn), decided_ids)
    logger.info(
        "auto_annotate done | total_processed=%d  rule=%d  learned_rule=%d  rag_direct=%d  rag_prompted=%d  llm=%d  failed=%d  low_conf=%d  skipped=%d",
        len(unannotated), rule_matched, learned_rule_annotated, rag_direct_annotated,
        rag_prompted_annotated, llm_annotated, llm_failed, low_confidence, already_annotated_count,
    )

    return AutoAnnotateResult(
        total_processed=len(unannotated),
        rule_matched=rule_matched,
        learned_rule_annotated=learned_rule_annotated,
        rag_direct_annotated=rag_direct_annotated,
        rag_prompted_annotated=rag_prompted_annotated,
        llm_annotated=llm_annotated,
        llm_failed=llm_failed,
        low_confidence=low_confidence,
        already_annotated=already_annotated_count,
        ai_active=settings.llm_provider != "none",
        llm_error=guard.reported_llm_error,
        embed_error=guard.embed_error,
        rag_prompted_error=guard.reported_stage_error("rag_prompted"),
    )


def _donor_weight(source: str | None) -> float:
    """Vote weight for a donor based on its annotation source.

    Human-verified / rule donors carry full weight; machine guesses (llm, rag_*)
    are downweighted so they cannot out-vote a human label or let one recurring
    machine-labeled merchant dominate the vote.
    """
    return 1.0 if source in _TRUSTED_SOURCES else settings.rag_machine_donor_weight


def _dedup_donors(annotated_matches: list[dict]) -> list[dict]:
    """Collapse donors that refer to the same counterparty to a single vote.

    Amount-clustered retrieval often returns the same recurring merchant several
    times (e.g. DISTRICT DINING ×3); counting each as an independent vote inflates
    its category's apparent agreement. Group by a stable counterparty key (UPI VPA,
    else canonical merchant, else normalized description) and keep only the nearest
    (smallest-distance) donor per group.
    """
    best_by_key: dict[str, dict] = {}
    for m in annotated_matches:
        key = _counterparty_key(m)
        existing = best_by_key.get(key)
        if existing is None or m["distance"] < existing["distance"]:
            best_by_key[key] = m
    # Preserve ascending-distance order for downstream margin logic.
    return sorted(best_by_key.values(), key=lambda m: m["distance"])


def _counterparty_key(match: dict) -> str:
    """Stable identity for a donor: UPI VPA → merchant → normalized description."""
    ann = match.get("annotation") or {}
    vpa = None
    upi_meta = match.get("upi_meta")
    if upi_meta:
        try:
            meta = json.loads(upi_meta) if isinstance(upi_meta, str) else upi_meta
            vpa = (meta.get("vpa") or "").lower() or None
        except (json.JSONDecodeError, AttributeError):
            pass
    if vpa:
        return f"vpa:{vpa}"
    merchant = (ann.get("merchant") or "").strip().lower()
    if merchant:
        return f"merchant:{merchant}"
    return f"desc:{(match.get('raw_description') or match['transaction_id']).strip().lower()}"


def _weighted_trusted_vote(annotated_matches: list[dict]) -> tuple[str | None, float, float]:
    """Aggregate donor categories into a source-weighted, deduplicated vote.

    Literature consistently finds majority/consensus aggregation more reliable than
    the single nearest neighbour (RankRAG 2024; VoteGCL 2026), so confidence and
    routing key off this vote rather than top-1 similarity.

    Returns (winning_category, winning_share, trusted_total_weight) where
    winning_share is the winner's fraction of the total weighted vote in [0,1].
    """
    if not annotated_matches:
        return None, 0.0, 0.0
    weights: dict[str, float] = {}
    trusted_weight = 0.0
    for m in annotated_matches:
        cat = m.get("category")
        if not cat:
            continue
        w = _donor_weight(m.get("source"))
        weights[cat] = weights.get(cat, 0.0) + w
        if m.get("source") in _TRUSTED_SOURCES:
            trusted_weight += w
    if not weights:
        return None, 0.0, 0.0
    total = sum(weights.values())
    winner, winner_weight = max(weights.items(), key=lambda kv: kv[1])
    return winner, winner_weight / total, trusted_weight


def _compute_agreement_factor(evidence: list[dict], top_category: str) -> float:
    """Discount factor based on how much of the evidence agrees on the top category.

    Source-weighted like the vote (_donor_weight), so a machine-labeled neighbour
    cannot veto a human label at full strength. Returns 1.0 when all evidence
    agrees, otherwise agreeing_weight_fraction ** rag_agreement_exponent.
    """
    total = sum(_donor_weight(m["source"]) for m in evidence)
    agree = sum(_donor_weight(m["source"]) for m in evidence if m["category"] == top_category)
    return (agree / total) ** settings.rag_agreement_exponent


def _is_evidence(match: dict) -> bool:
    """A donor similar enough to count as evidence at all.

    The novelty gate refuses RAG when the best match is below
    rag_similarity_floor; the same floor applies to every donor. Top-K is
    otherwise "one relevant merchant + K-1 random ones", and the more merchants
    a user teaches, the more random neighbours would dilute the vote.
    """
    return 1.0 - match["distance"] >= settings.rag_similarity_floor


def _contradicts_user(stats: LabelStats | None, category: str) -> bool:
    """Whether the user's own verified labels for this payee say to ask: they
    disagree among themselves, or agree on another category. A payee whose labels
    earned a rule in spite of a disagreement was settled by it before this runs."""
    return stats is not None and stats.total >= 2 and (stats.support < stats.total or stats.category != category)


def _compute_margin_factor(top_distance: float, next_diff_distance: float | None) -> float:
    """Discount factor based on the distance margin to the nearest different-category match.

    Returns 1.0 when the gap is large enough (clear winner) or no different category exists.
    Linearly interpolates from 0.85 (tied) to 1.0 (at rag_margin_safe distance apart).
    """
    if next_diff_distance is None:
        return 1.0
    margin = next_diff_distance - top_distance
    if margin >= settings.rag_margin_safe:
        return 1.0
    return 0.85 + 0.15 * (margin / settings.rag_margin_safe)


def _fuse_counterparty_prior(
    confidence: float,
    chosen_category: str,
    prior: CounterpartyPrior,
) -> tuple[float, str]:
    """Late-fuse the counterparty recurrence prior into a rag_prompted confidence.

    Out-of-band signal: the embedding/KNN can't see that a counterparty recurs, but
    the user's own history can. We adjust *confidence/routing only* - never the label
    - consistent with the prior being a weak-but-orthogonal evidence source.

    - established prior AGREES with the chosen label → "rescue": lift confidence
      toward prior.probability so genuine recurring transfers (which category-level
      calibration over-punishes, e.g. MEENA VERMA) clear the review threshold.
    - established prior DISAGREES → "tighten": cap below threshold so it routes to
      review. Catches both the cab-misfire and a recurring contact's occasional
      off-category spend (the irreducible ~15% the floor can't fix).
    - not established (cold start / first-time counterparty) → "neutral": no change.

    Returns (new_confidence, effect) where effect ∈ {"rescue","tighten","neutral"}.
    """
    if not settings.counterparty_prior_enabled or not prior.established:
        return confidence, "neutral"

    if prior.category == chosen_category:
        # Rescue: don't reduce an already-confident score; only raise a dampened one,
        # bounded by how strongly the counterparty supports this category.
        rescued = max(confidence, round(prior.probability, 4))
        return rescued, ("rescue" if rescued > confidence else "neutral")

    # Disagreement: an established counterparty prior contradicts the per-txn pick.
    capped = min(confidence, settings.rag_defer_confidence_cap)
    return capped, ("tighten" if capped < confidence else "neutral")


def _try_rag_annotation(
    conn: sqlite3.Connection,
    txn: TxnRow,
    category_list: list[str],
    before_txn_date: str | None = None,
    ctx: dict | None = None,
    *,
    as_of: str | None,
    query_vec: list[float] | None = None,
    allow_llm: bool = True,
    guard: RunGuard | None = None,
) -> tuple[AnnotationCreate | None, ReasoningTrace | None]:
    """Attempt RAG-based annotation.

    as_of bounds the label history the conflict check and prior consult (see
    rule_annotation). query_vec, when given, is the transaction's stored vector
    and no embedding call is made. allow_llm=False stops after the rag_direct
    decision (no rag_prompted LLM call), for deterministic re-evaluation.
    guard, when given (auto_annotate), routes the embedding and LLM calls
    through the run's circuit breakers; without it they raise as usual.

    Returns (AnnotationCreate, ReasoningTrace) with source='rag_direct'
    or 'rag_prompted', or (None, None) if the embedding service is
    unavailable or no similar annotated transactions exist (caller falls through
    to plain LLM).

    before_txn_date is set only by the time-split eval harness: it restricts
    retrieval and the counterparty prior to history strictly before that date.

    ctx, when given, is the per-txn routing-trail accumulator ({"skips": [...],
    "embed_text": ...}): this function appends why each RAG branch fell through
    and records the embed text, so the trace of whichever stage finally decides
    (including the plain-LLM fallback in the caller) explains the whole path.
    """
    if ctx is None:
        ctx = {"skips": [], "embed_text": None}
    skips: list[str] = ctx["skips"]

    embed_text = build_embed_text(txn)
    # guard.embed would raise anyway once off; skipping here just keeps the
    # log to one "embeddings unavailable" line per run instead of one per row.
    if query_vec is None and guard is not None and guard.embeddings_off:
        skips.append(f"rag: embeddings off for the rest of this run ({guard.embed_error or 'not configured'})")
        return None, None
    if query_vec is None:
        try:
            query_vec = guard.embed(embed_text) if guard is not None else get_embedding_single(embed_text)
        except Exception as e:
            logger.warning("rag | embedding failed | txn=%s  error=%s", txn["id"], e)
            skips.append(f"rag: embedding failed ({e})")
            return None, None  # embedding service down - fall through to plain LLM
    ctx["embed_text"] = embed_text

    similar = find_similar(
        conn,
        query_vec,
        top_k=settings.rag_top_k,
        exclude_transaction_ids=[txn["id"]],
        before_txn_date=before_txn_date,
    )

    if not similar:
        logger.debug("rag | no similar found | txn=%s  desc=%r", txn["id"], txn["raw_description"])
        skips.append("rag: no embedded transactions to retrieve from")
        return None, None

    # Novelty gate: if the best match is too far away, the examples are noise
    best_similarity = 1.0 - similar[0]["distance"]
    if best_similarity < settings.rag_similarity_floor:
        logger.debug(
            "rag | novelty gate | txn=%s  best_sim=%.4f < floor=%.4f → skip RAG",
            txn["id"], best_similarity, settings.rag_similarity_floor,
        )
        skips.append(
            f"rag: novelty gate - best similarity {best_similarity:.4f} < "
            f"rag_similarity_floor {settings.rag_similarity_floor}"
        )
        return None, None

    # Fetch annotations for all top-K matches upfront (used for agreement + margin analysis)
    top_match = similar[0]
    cosine_similarity = best_similarity
    ann_by_txn = _annotations_by_transaction(conn, [m["transaction_id"] for m in similar])
    # Counterparty metadata (VPA, description) for the donors, used to dedup the vote.
    donor_txn_by_id = _donor_transactions([m["transaction_id"] for m in similar], conn)
    annotated_matches = []
    for match in similar:
        ann = ann_by_txn.get(match["transaction_id"])
        if ann:
            donor_txn = donor_txn_by_id.get(match["transaction_id"], {})
            annotated_matches.append({
                "transaction_id": match["transaction_id"],
                "distance": match["distance"],
                "category": ann.get("category"),
                "source": ann.get("source"),
                "annotation": ann,
                "upi_meta": donor_txn.get("upi_meta"),
                "raw_description": donor_txn.get("raw_description"),
            })

    # Deduplicate recurring counterparties to one vote before any agreement logic,
    # then keep only donors similar enough to be evidence.
    annotated_matches = _dedup_donors(annotated_matches)
    evidence = [m for m in annotated_matches if _is_evidence(m)]

    logger.debug(
        "rag | top match | txn=%s  similar_txn=%s  cosine_sim=%.4f  threshold=%.4f  annotated_k=%d",
        txn["id"], top_match["transaction_id"], cosine_similarity, settings.rag_direct_threshold, len(annotated_matches),
    )

    # Source-weighted, deduplicated vote across the donors - the basis for
    # confidence and the reject/defer decision (more reliable than top-1 similarity).
    vote_category, vote_share, trusted_weight = _weighted_trusted_vote(evidence)

    # Reasoning trace: the deduped neighbours behind this decision, with their
    # cosine similarity. Built once and shared by both the rag_direct and
    # rag_prompted branches below. Always persisted (see _persist); dev_mode only
    # gates whether the API/UI surface it, so flipping it on explains past runs too.
    trace_neighbours = [
        TraceNeighbour(
            transaction_id=m["transaction_id"],
            raw_description=m.get("raw_description"),
            category=m.get("category"),
            source=m.get("source"),
            distance=round(m["distance"], 4),
            similarity=round(1.0 - m["distance"], 4),
            below_floor=not _is_evidence(m),
        )
        for m in annotated_matches
    ]

    # rag_direct: top match above similarity threshold → copy its annotation directly
    # Only trust human-verified or rule-matched annotations;
    # LLM/RAG-sourced donors fall through to rag_prompted so the LLM re-evaluates.
    if cosine_similarity >= settings.rag_direct_threshold:
        donor_ann = evidence[0]["annotation"] if evidence else None
        if donor_ann and donor_ann.get("source") in _TRUSTED_SOURCES:
            top_category = donor_ann["category"]

            # Agreement factor: penalize if top-K matches disagree on category
            agreement_factor = _compute_agreement_factor(evidence, top_category)

            # Margin factor: penalize if nearest different-category match is close.
            # Use the deduped nearest donor's distance so both sides of the margin
            # come from the same (post-dedup) donor set.
            nearest_distance = evidence[0]["distance"]
            next_diff_distance = next(
                (m["distance"] for m in evidence if m.get("category") != top_category),
                None,
            )
            margin_factor = _compute_margin_factor(nearest_distance, next_diff_distance)

            confidence = round(cosine_similarity * agreement_factor * margin_factor, 4)
            logger.debug(
                "rag_direct | txn=%s  → %s/%s  cosine=%.4f  agreement=%.4f  margin=%.4f  conf=%.4f  donor_source=%s",
                txn["id"], top_category, donor_ann.get("subcategory"),
                cosine_similarity, agreement_factor, margin_factor, confidence, donor_ann["source"],
            )
            trace = ReasoningTrace(
                stage="rag_direct",
                final_confidence=confidence,
                best_similarity=round(cosine_similarity, 4),
                neighbours=trace_neighbours,
                evidence_count=len(evidence),
                vote_category=vote_category,
                vote_share=round(vote_share, 4) if vote_share is not None else None,
                trusted_weight=round(trusted_weight, 4) if trusted_weight is not None else None,
                agreement_factor=round(agreement_factor, 4),
                margin_factor=round(margin_factor, 4),
                thresholds=_threshold_snapshot(
                    "rag_similarity_floor", "rag_direct_threshold", "rag_margin_safe",
                    "rag_agreement_exponent", "rag_machine_donor_weight",
                    "confidence_threshold",
                ),
                skips=skips,
                embed_text=embed_text,
            )
            ann = AnnotationCreate(
                transaction_id=txn["id"],
                merchant=donor_ann.get("merchant"),
                category=top_category,
                subcategory=donor_ann.get("subcategory"),
                tags=parse_string_list(donor_ann.get("tags")),
                confidence=confidence,
                source="rag_direct",
            )
            # What a neighbour is says nothing the user's own answers for this payee dispute,
            # and a neighbour's Self Transfer is about the neighbour's payee.
            _apply_fact_gate(conn, txn, ann, trace, as_of)
            return ann, trace
        elif donor_ann:
            logger.debug(
                "rag_direct skipped | txn=%s  donor_source=%s (untrusted) → falling through to rag_prompted",
                txn["id"], donor_ann.get("source"),
            )
            skips.append(
                f"rag_direct: nearest donor source '{donor_ann.get('source')}' untrusted "
                f"(similarity {cosine_similarity:.4f} ≥ rag_direct_threshold "
                f"{settings.rag_direct_threshold})"
            )
        else:
            skips.append(
                f"rag_direct: similarity {cosine_similarity:.4f} ≥ threshold but nearest donor has no annotation"
            )
    else:
        skips.append(
            f"rag_direct: best similarity {cosine_similarity:.4f} < "
            f"rag_direct_threshold {settings.rag_direct_threshold}"
        )

    if not allow_llm:
        skips.append("rag_prompted: skipped (deterministic re-evaluation)")
        return None, None

    # rag_prompted: inject similar examples as few-shot context into the LLM prompt
    # Examples, the majority hint and the off-example check all come from the
    # same evidence the vote uses: below-floor neighbours are not shown either.
    examples = _build_examples_from_similar(conn, [m for m in similar if _is_evidence(m)], ann_by_txn)
    logger.debug("rag_prompted | txn=%s  examples=%d", txn["id"], len(examples))
    if examples:
        # Checked only once there is a call to skip, so a row with no examples
        # never counts as one the switched-off stage cost.
        off = guard.skip_reason("rag_prompted") if guard is not None else None
        if off is not None:
            skips.append(f"rag_prompted: off for the rest of this run ({off})")
            return None, None
        # Pass the example-category majority as a hint so the LLM weighs the
        # retrieved neighbors over its pretraining prior. Use the categories the
        # LLM actually sees (the selected examples), so the off-example cap below
        # judges against the real prompt content.
        example_categories = [e["category"] for e in examples if e.get("category")]
        majority_category, majority_count = _majority_category(example_categories)
        llm_args = (txn, category_list, examples, majority_category, majority_count)
        llm_result = (
            guard.llm(annotate_transaction_llm_with_examples, *llm_args, stage="rag_prompted")
            if guard is not None
            else annotate_transaction_llm_with_examples(*llm_args)
        )
        if llm_result is not None:
            category = _normalize_category(llm_result.category, category_list)
            dampening = get_calibrated_dampening(conn, "rag_prompted", category)
            confidence = round(llm_result.confidence * dampening, 4)
            caps_applied: list[str] = []

            # Seam A: counterparty recurrence prior - out-of-band, computed from the
            # user's own prior labels (causal: bounded by this txn's date, excludes
            # self). Inert for unknown/first-time counterparties.
            prior = counterparty_prior(conn, txn, as_of=as_of)

            # Off-example backstop: if the LLM picked a category that none of the
            # retrieved examples used, it's likely falling back on its prior rather
            # than the evidence. Don't override it (the example majority can itself
            # be a coincidence of amount), but cap confidence so it lands in the
            # review queue instead of being auto-accepted.
            if example_categories and category not in set(example_categories):
                capped = min(confidence, settings.rag_offexample_confidence_cap)
                logger.info(
                    "rag_prompted off-example | txn=%s  → %s (not in examples %s)  conf %.4f → %.4f",
                    txn["id"], category, sorted(set(example_categories)), confidence, capped,
                )
                confidence = capped
                caps_applied.append("off_example")

            # Reject/defer band: only when the LLM is *itself* uncertain AND the
            # trusted donors are split with no clear winner. This is the genuinely
            # undecidable case (e.g. an unfamiliar small UPI to a bare personal name
            # whose amount-neighbors are part cab, part family transfer) - the
            # description carries no signal and neither does history, so route to a
            # human. We deliberately do NOT defer when the LLM is confident (a
            # merchant it recognizes, e.g. 'Zomato', 'Miya Kebabs'); the noisy
            # amount-driven neighbor vote must not override a grounded decision.
            elif (
                trusted_weight > 0
                and vote_share < settings.rag_consensus_floor
                and llm_result.confidence < settings.rag_defer_llm_confidence
            ):
                capped = min(confidence, settings.rag_defer_confidence_cap)
                logger.info(
                    "rag_prompted defer | txn=%s  → %s  llm_conf=%.2f  trusted_vote_share=%.2f < floor=%.2f  conf %.4f → %.4f",
                    txn["id"], category, llm_result.confidence, vote_share,
                    settings.rag_consensus_floor, confidence, capped,
                )
                confidence = capped
                caps_applied.append("defer")

            # Seam B: fuse the counterparty prior. Applied after the existing caps so
            # it can rescue a genuine recurring transfer past category-calibration
            # dampening, or tighten further when an established prior disagrees with
            # the per-txn pick. Adjusts confidence/routing only, never the label.
            confidence, prior_effect = _fuse_counterparty_prior(confidence, category, prior)
            if prior_effect != "neutral":
                caps_applied.append(f"counterparty_{prior_effect}")
                logger.info(
                    "rag_prompted counterparty %s | txn=%s  → %s  prior=%s (n=%d p=%.2f)  conf→%.4f",
                    prior_effect, txn["id"], category, prior.category,
                    prior.n_prior, prior.probability, confidence,
                )

            logger.debug(
                "rag_prompted result | txn=%s  → %s/%s  raw_conf=%.2f  dampened_conf=%.4f",
                txn["id"], category, llm_result.subcategory, llm_result.confidence, confidence,
            )
            trace = ReasoningTrace(
                stage="rag_prompted",
                final_confidence=confidence,
                best_similarity=round(best_similarity, 4),
                neighbours=trace_neighbours,
                evidence_count=len(evidence),
                vote_category=vote_category,
                vote_share=round(vote_share, 4) if vote_share is not None else None,
                trusted_weight=round(trusted_weight, 4) if trusted_weight is not None else None,
                caps_applied=caps_applied,
                counterparty_prior_category=prior.category if prior.established else None,
                counterparty_prior_probability=prior.probability if prior.established else None,
                counterparty_prior_n=prior.n_prior if prior.established else None,
                counterparty_prior_effect=prior_effect,
                llm_reasoning=llm_result.reasoning,
                raw_confidence=llm_result.confidence,
                dampening_factor=round(dampening, 4),
                calibration_bucket=f"rag_prompted/{category}",
                thresholds=_threshold_snapshot(
                    "rag_similarity_floor", "rag_direct_threshold",
                    "rag_consensus_floor", "rag_defer_llm_confidence",
                    "rag_defer_confidence_cap", "rag_offexample_confidence_cap",
                    "counterparty_min_observations", "counterparty_dominance_floor",
                    "confidence_threshold",
                ),
                skips=skips,
                embed_text=embed_text,
                prompt_examples=[
                    TraceExample(
                        raw_description=e.get("raw_description"),
                        category=e.get("category"),
                        subcategory=e.get("subcategory"),
                        source=e.get("source"),
                    )
                    for e in examples
                ],
                majority_category=majority_category,
                majority_count=majority_count,
                **_llm_telemetry_fields(llm_result),
            )
            ann = AnnotationCreate(
                transaction_id=txn["id"],
                merchant=llm_result.merchant,
                category=category,
                subcategory=_normalize_subcategory(category, llm_result.subcategory, category_list),
                tags=llm_result.tags,
                confidence=confidence,
                source="rag_prompted",
            )
            _apply_fact_gate(conn, txn, ann, trace, as_of)
            return ann, trace
        logger.warning("rag_prompted | llm returned nothing | txn=%s", txn["id"])
        skips.append("rag_prompted: llm returned nothing")
        ctx["rag_llm_failed"] = True  # the plain-prompt stage serves it last
        return None, None

    skips.append("rag_prompted: no annotated examples to prompt with")
    return None, None


def gate_fact_categories(
    conn: sqlite3.Connection, txn: TxnRow, category: str, subcategory: str | None, confidence: float,
    *, as_of: str | None,
) -> tuple[str, str | None, float, str | None]:
    """Accept a retrieved or model-produced category only when the user's own answers
    for the payee don't dispute it and the facts it needs are known. Every stage after
    the rules passes here, in the app and in the eval.

    A payee whose answers disagree, that the user removed in Settings, or that is only a
    payment app's name (every shop behind it shares that) is asked about (confidence
    capped, category kept) until a learned rule settles it: no stage accepts it on the
    strength of one side, of what the user told us to forget, or of one shop's answer.

    Self Transfers means "the payee is me". A name (to the LLM) or a nearby
    vector (to retrieval) can't establish that, and an unverified one silently
    drops real spending from every insight. It stands only when the user's own
    verified labels for this payee and direction (as of as_of, like every other
    history read) are mostly Self Transfers; a People entry marked "self" is
    handled by the person rule before any model runs. Otherwise it becomes
    Transfers > Peer Transfer for review. Returns (category, subcategory,
    confidence, cap or None).
    """
    stats = label_stats(verified_labels(
        conn, txn["counterparty_key"], txn["debit_credit"], before_txn_date=as_of, exclude_transaction_id=txn["id"],
    )) if txn["counterparty_key"] else None
    capped = min(confidence, settings.rag_defer_confidence_cap)
    if category == "Self Transfers" and (stats is None or stats.category != category or stats.purity <= 0.5):
        return "Transfers", "Peer Transfer", capped, "self_transfer_unverified"
    if _contradicts_user(stats, category):
        return category, subcategory, capped, "counterparty_conflict"
    if stats is not None and is_suppressed(conn, txn["counterparty_key"], txn["debit_credit"]):
        return category, subcategory, capped, "payee_forgotten"
    if txn["counterparty_key"] and only_a_payment_app(txn["counterparty_key"]) and lookup_learned_rule(
        conn, txn["counterparty_key"], txn["debit_credit"],
        before_txn_date=as_of, exclude_transaction_id=txn["id"], txn=txn,
    ) is None:
        return category, subcategory, capped, "payment_app_name"
    return category, subcategory, confidence, None


def _apply_fact_gate(
    conn: sqlite3.Connection, txn: TxnRow, ann: AnnotationCreate, trace: ReasoningTrace, as_of: str | None
) -> None:
    category, subcategory, confidence, cap = gate_fact_categories(
        conn, txn, ann.category, ann.subcategory, ann.confidence, as_of=as_of
    )
    if cap is not None:
        ann.category, ann.subcategory, ann.confidence = category, subcategory, confidence
        trace.final_confidence = confidence
        trace.caps_applied.append(cap)


def _majority_category(categories: list[str]) -> tuple[str | None, int]:
    """Return the most common category and its count, or (None, 0) if empty."""
    if not categories:
        return None, 0
    top_category, count = Counter(categories).most_common(1)[0]
    return top_category, count


def _annotations_by_transaction(conn: sqlite3.Connection, transaction_ids: list[str]) -> dict[str, dict]:
    """The labels of donor transactions in one query, keyed by transaction id. A label
    that teaches nothing (TEACHES_SQL) is left out: its transaction is as good as unlabelled."""
    if not transaction_ids:
        return {}
    placeholders = ",".join("?" * len(transaction_ids))
    rows = conn.execute(
        f"SELECT a.* FROM annotations a WHERE a.transaction_id IN ({placeholders}) AND {TEACHES_SQL}",
        transaction_ids,
    ).fetchall()
    return {row["transaction_id"]: dict(row) for row in rows}


def _donor_transactions(transaction_ids: list[str], conn: sqlite3.Connection) -> dict[str, dict]:
    """Fetch id, upi_meta, raw_description for donor transactions, keyed by id.

    Used to derive a stable counterparty key for vote deduplication.
    """
    if not transaction_ids:
        return {}
    placeholders = ",".join("?" * len(transaction_ids))
    rows = conn.execute(
        f"SELECT id, upi_meta, raw_description FROM transactions WHERE id IN ({placeholders})",
        transaction_ids,
    ).fetchall()
    return {row["id"]: dict(row) for row in rows}


def _build_examples_from_similar(
    conn: sqlite3.Connection,
    similar: list[dict],
    ann_by_txn: dict[str, dict],
) -> list[dict]:
    """Fetch transaction details for similar matches to use as few-shot examples."""
    txn_ids = [m["transaction_id"] for m in similar]
    placeholders = ",".join("?" * len(txn_ids))
    txn_by_id = {
        row["id"]: row
        for row in conn.execute(
            f"SELECT * FROM transactions WHERE id IN ({placeholders})", txn_ids
        ).fetchall()
    } if txn_ids else {}

    examples = []
    for match in similar:
        txn_row = txn_by_id.get(match["transaction_id"])
        ann_row = ann_by_txn.get(match["transaction_id"])
        if txn_row is None or ann_row is None:
            continue
        upi_note = json.loads(txn_row["upi_meta"])["note"] if txn_row["upi_meta"] else None
        examples.append({
            "raw_description": txn_row["raw_description"],
            "upi_note": upi_note,
            "amount": txn_row["amount"],
            "debit_credit": txn_row["debit_credit"],
            "txn_date": txn_row["txn_date"],
            "category": ann_row["category"],
            "subcategory": ann_row.get("subcategory"),
            "merchant": ann_row.get("merchant"),
            "source": ann_row.get("source"),
        })

    # Prioritize human-verified examples first - LLMs are sensitive to example ordering
    _SOURCE_PRIORITY = {"manual": 0, "rule": 1, "imported": 2}
    examples.sort(key=lambda e: _SOURCE_PRIORITY.get(e.get("source", ""), 9))
    return examples


# ---------------------------------------------------------------------------
# Re-evaluation: new human evidence re-decides existing machine labels
# ---------------------------------------------------------------------------

# Bound on the neighbours one human decision re-decides: they are added to the payee's
# own payments only up to this many in all. Each costs a few indexed queries and one
# vector scan (no network), so this keeps a label click interactive on a large ledger.
# The payee's own are never cut off: the answer was about them.
_REEVALUATION_LIMIT = 60


@dataclass(frozen=True)
class StageContext:
    """What every deterministic stage reads, loaded once per run."""
    known_people: list[tuple[str, str, str | None]]
    user_rules: list[dict]
    policies: list[dict]
    category_list: list[str]


def load_stage_context(conn: sqlite3.Connection) -> StageContext:
    return StageContext(
        known_people=[(p["name"], p["upi"].lower(), p["relationship"]) for p in list_people(conn) if p["upi"]],
        user_rules=list_user_rules(conn, enabled_only=True),
        policies=list_policies(conn, enabled_only=True),
        category_list=get_category_names_flat(conn),
    )


def _labeled(conn: sqlite3.Connection, sources: frozenset[str], where: str, params: tuple) -> list[str]:
    return [
        r[0] for r in conn.execute(
            f"SELECT t.id FROM transactions t JOIN annotations a ON a.transaction_id = t.id "
            f"WHERE a.source IN ({','.join('?' * len(sources))}) AND {where} AND {OUTSIDE_CLOSED_MONTHS_SQL} "
            f"ORDER BY a.confidence, t.id",
            (*sorted(sources), *params),
        )
    ]


def _guesses(conn: sqlite3.Connection, where: str = "1", params: tuple = ()) -> list[str]:
    """Labels below the review bar that the app itself gave: they wait in Check."""
    return _labeled(conn, GUESS_SOURCES, f"a.confidence < ? AND {where}", (get_confidence_threshold(conn), *params))


def _unannotated(conn: sqlite3.Connection, where: str = "1", params: tuple = ()) -> list[str]:
    """Payments no annotation covers: with AI off or a failed run they wait in
    the review queue like a low-confidence label does, so a new rule, policy or
    donor can settle them too."""
    return [
        r[0] for r in conn.execute(
            "SELECT t.id FROM transactions t LEFT JOIN annotations a ON a.transaction_id = t.id "
            f"WHERE a.id IS NULL AND {where} AND {OUTSIDE_CLOSED_MONTHS_SQL} ORDER BY t.id",
            params,
        )
    ]


def _waiting(conn: sqlite3.Connection, where: str = "1", params: tuple = ()) -> list[str]:
    """Everything that waits: guesses, and payments with no label yet."""
    return _guesses(conn, where, params) + _unannotated(conn, where, params)


def _payees_of(conn: sqlite3.Connection, transaction_ids: list[str]) -> tuple[str, tuple]:
    """A WHERE for every payment of these payments' payees, in the same direction."""
    ids = json.dumps(transaction_ids)
    return ("(t.counterparty_key, t.debit_credit) IN (SELECT counterparty_key, debit_credit FROM transactions "
            "WHERE id IN (SELECT value FROM json_each(?)))"), (ids,)


def _lost_their_answer(
    conn: sqlite3.Connection, where: str, params: tuple, corrected: list[str] | None = None
) -> list[str]:
    """Sorted payments that were given their label by an answer of the user's which no
    longer says it. A remembered payee's: no answer for it says the category any more, or
    they still do but no longer with that subcategory. One copied from similar payments:
    its recorded evidence names one of `corrected` that was the user's answer already, and
    neither the rest of the evidence nor the payee's own answers say the category."""
    lost = []
    for row in conn.execute(
        f"SELECT t.*, a.category AS given, a.subcategory AS given_sub, a.source, a.reasoning "
        f"FROM transactions t JOIN annotations a ON a.transaction_id = t.id "
        f"WHERE a.source IN ('learned_rule', 'rag_direct') AND a.confidence >= ? AND {where} "
        f"AND {OUTSIDE_CLOSED_MONTHS_SQL} ORDER BY t.id",
        (get_confidence_threshold(conn), *params),
    ).fetchall():
        txn = dict(row)
        if txn["source"] == "rag_direct":
            # The first versions stored no below_floor, and some labels have no evidence.
            evidence = json.loads(txn["reasoning"] or "null") or {}
            spoke = {n["transaction_id"]: n["source"] for n in evidence.get("neighbours") or []
                     if n["category"] == txn["given"] and not n.get("below_floor")}
            if not any(spoke.get(t) in VERIFIED_SOURCES for t in corrected or []):
                continue
            if conn.execute(
                "SELECT 1 FROM annotations WHERE transaction_id IN (SELECT value FROM json_each(?)) AND category = ? "
                f"AND source IN ({','.join('?' * len(VERIFIED_SOURCES))}) LIMIT 1",
                (json.dumps(sorted(spoke)), txn["given"], *VERIFIED_SOURCES),
            ).fetchone():
                continue
        answers = answers_about(conn, txn) if txn["counterparty_key"] else []
        if not any(a["category"] == txn["given"] for a in answers):
            lost.append(txn["id"])
        elif txn["source"] == "learned_rule" and txn["given_sub"] not in {a["subcategory"] for a in answers}:
            rule = lookup_learned_rule(
                conn, txn["counterparty_key"], txn["debit_credit"], before_txn_date=None, txn=txn)
            if rule is not None and rule.category == txn["given"]:
                lost.append(txn["id"])
    return lost


def reevaluation_candidates(conn: sqlite3.Connection, taught_ids: list[str]) -> list[str]:
    """What new human labels on taught_ids could change: what waits for the same payees,
    and what was sorted from an answer that is no longer given (_lost_their_answer). For a
    single label, the interactive case, also the stored-vector neighbours above the
    similarity floor. Every other sorted payment stays as it is. A bulk relabel is by payee
    already, so it skips the neighbour scan."""
    of_payee = _payees_of(conn, taught_ids)
    found = dict.fromkeys(_waiting(conn, *of_payee) + _lost_their_answer(conn, *of_payee, taught_ids))
    limit = max(len(found), _REEVALUATION_LIMIT)
    if len(taught_ids) == 1:
        vec = stored_embedding(conn, taught_ids[0])
        if vec is not None:
            near = json.dumps([
                m["transaction_id"]
                for m in find_similar(conn, vec, top_k=settings.rag_top_k * 4, exclude_transaction_ids=taught_ids)
                if _is_evidence(m)
            ])
            is_near = "t.id IN (SELECT value FROM json_each(?))", (near,)
            found.update(dict.fromkeys(_guesses(conn, *is_near) + _lost_their_answer(conn, *is_near, taught_ids)))
    return [t for t in found if t not in set(taught_ids)][:limit]


def _label_tuple(source, category, subcategory, merchant, confidence) -> tuple:
    return (source, category, subcategory, merchant, round(confidence, 4))


def reevaluate_machine_labels(
    conn: sqlite3.Connection, transaction_ids: list[str], *, reason: str, retrieval: bool = True,
    withdrawn: bool = False, record: _Recording | None = None,
) -> list[dict]:
    """Re-decide existing machine labels with the deterministic stages only.

    Each transaction runs user rules, the person rule, merchant rules, learned
    rules, then rag_direct on its stored vector (never the LLM, never a network
    call), against every label known now. A payment with no annotation yet is a
    candidate too: a decision gives it its first label (any confidence, as the
    alternative is no label at all), and no decision leaves it as it was.
      - An old learned_rule/rag_direct label was itself deterministic, so a fresh
        decision supersedes it, downwards too. With no decision it is demoted
        into review; a rag_direct label only when retrieval actually ran and
        declined, so one without a stored vector is left alone.
      - An old LLM label is replaced only by a better decision: one that clears
        the review bar or is more confident.
    retrieval=False runs the rule stages only (all a policy change needs);
    then the only demotion is of a policy label no policy covers any more.
    withdrawn=True says the evidence these labels rest on has been taken back (an
    undo): any new decision supersedes them, and with none they are demoted, stored
    vector or not. `record` puts what is written into a change, in the same
    transaction: change.extend for the change that caused this, changes.carrying after
    an undo.
    Decisions are made first; the writes then run in one short write transaction that
    looks at the closed months again (a month may have closed meanwhile), and
    replace_machine_annotation refuses rows a human labeled meanwhile.

    Returns the changed rows: {transaction_id, category, subcategory, merchant,
    confidence, source, resolved} where resolved means "no longer needs review".
    """
    threshold = get_confidence_threshold(conn)
    stage = load_stage_context(conn)
    decisions: list[tuple[dict, AnnotationCreate | None, ReasoningTrace | None]] = []
    # A closed month's labels are frozen: whoever picked these ids, they are not re-decided.
    frozen = ids_touching_closed(conn, list(transaction_ids))
    for txn_id in transaction_ids:
        if txn_id in frozen:
            continue
        txn = dict(conn.execute(
            "SELECT t.*, a.id AS annotation_id, a.category AS old_category, a.subcategory AS old_subcategory, "
            "a.merchant AS old_merchant, COALESCE(a.confidence, 0.0) AS old_confidence, a.source AS old_source "
            "FROM transactions t LEFT JOIN annotations a ON a.transaction_id = t.id WHERE t.id = ?",
            (txn_id,),
        ).fetchone())
        may = GUESS_SOURCES if txn["old_confidence"] < threshold else MACHINE_SOURCES
        if txn["annotation_id"] is not None and txn["old_source"] not in may:
            continue
        result, trace = rule_annotation(
            conn, txn, stage.known_people, stage.user_rules, stage.policies, as_of=None
        )
        deterministic_old = withdrawn or txn["old_source"] in ("learned_rule", "rag_direct", "policy")
        if result is None and not retrieval:
            if txn["old_source"] == "policy" and txn["old_confidence"] >= threshold:
                decisions.append((txn, None, None))  # no policy covers it any more
            continue
        if result is None:
            vec = stored_embedding(conn, txn_id)
            if vec is None and not withdrawn and txn["old_source"] != "learned_rule":
                continue  # retrieval can't run for this row: no verdict either way
            if vec is not None:
                result, trace = _try_rag_annotation(
                    conn, txn, stage.category_list, as_of=None, query_vec=vec, allow_llm=False
                )
        if result is None:
            if deterministic_old and txn["old_confidence"] >= threshold:
                decisions.append((txn, None, None))  # its rule or donor no longer holds
            continue
        new = _label_tuple(result.source, result.category, result.subcategory, result.merchant, result.confidence)
        old = _label_tuple(txn["old_source"], txn["old_category"], txn["old_subcategory"],
                           txn["old_merchant"], txn["old_confidence"])
        better = result.confidence >= threshold or result.confidence > txn["old_confidence"]
        if new != old and (deterministic_old or better):
            trace.trigger = reason
            decisions.append((txn, result, trace))

    changed: list[dict] = []
    if not decisions:
        return changed
    with write_transaction(conn), record(conn) if record else nullcontext():
        # A month can close while the decisions above were being made (vectors, rules). Look again
        # inside the write lock: a close cannot land after this point, so what is skipped here stays out.
        frozen = ids_touching_closed(conn, [txn["id"] for txn, _, _ in decisions])
        for txn, result, trace in decisions:
            if txn["id"] in frozen:
                continue
            if txn["annotation_id"] is None:
                if insert_annotation(conn, Annotation(
                    transaction_id=txn["id"], merchant=result.merchant, category=result.category,
                    subcategory=result.subcategory, tags=dump_string_list(result.tags),
                    confidence=result.confidence, source=result.source, reasoning=trace.model_dump_json(),
                )):
                    changed.append({
                        "transaction_id": txn["id"], "category": result.category, "subcategory": result.subcategory,
                        "merchant": result.merchant, "confidence": result.confidence, "source": result.source,
                        "resolved": result.confidence >= threshold,
                    })
            elif result is None:
                if demote_machine_annotation(conn, txn["annotation_id"], settings.rag_defer_confidence_cap):
                    changed.append({
                        "transaction_id": txn["id"], "category": txn["old_category"],
                        "subcategory": txn["old_subcategory"], "merchant": txn["old_merchant"],
                        "confidence": settings.rag_defer_confidence_cap, "source": txn["old_source"], "resolved": False,
                    })
            elif replace_machine_annotation(
                conn, txn["annotation_id"],
                merchant=result.merchant, category=result.category, subcategory=result.subcategory,
                tags=dump_string_list(result.tags), confidence=result.confidence, source=result.source,
                reasoning=trace.model_dump_json(),
            ):
                changed.append({
                    "transaction_id": txn["id"], "category": result.category, "subcategory": result.subcategory,
                    "merchant": result.merchant, "confidence": result.confidence, "source": result.source,
                    "resolved": result.confidence >= threshold,
                })
    if changed:
        logger.info("reevaluate (%s) | %d candidates  changed=%d", reason, len(transaction_ids), len(changed))
    return changed


def reevaluate_after_teaching(
    conn: sqlite3.Connection, taught_ids: list[str], candidates: list[str] | None = None,
    record: _Recording | None = None,
) -> list[dict]:
    """Propagate fresh human labels: re-decide the machine labels they could change.

    `candidates` saves the search when the caller has made it. `record` puts the new
    decisions into the change that taught."""
    if candidates is None:
        candidates = reevaluation_candidates(conn, taught_ids)
    return reevaluate_machine_labels(conn, candidates, reason="teaching", record=record)


def _rested_by_retrieval(conn: sqlite3.Connection, undone: list[str], since: str) -> list[str]:
    """Retrieval labels made since `since` whose recorded evidence (annotations.reasoning,
    stored for every run) has one of `undone` speaking for their category."""
    return [
        r[0] for r in conn.execute(
            f"SELECT t.id FROM transactions t JOIN annotations a ON a.transaction_id = t.id "
            f"WHERE a.source IN ('rag_direct', 'rag_prompted') AND a.annotated_at >= ? "
            f"AND {OUTSIDE_CLOSED_MONTHS_SQL} AND EXISTS ("
            f"SELECT 1 FROM json_each(a.reasoning, '$.neighbours') n "
            f"WHERE json_extract(n.value, '$.transaction_id') IN ({','.join('?' * len(undone))}) "
            f"AND json_extract(n.value, '$.category') = a.category "
            f"AND NOT json_extract(n.value, '$.below_floor')) ORDER BY t.id",
            (since, *undone),
        )
    ]


def reevaluate_after_undo(
    conn: sqlite3.Connection, taught: list[tuple[str, str]], since: str, restored: list[str]
) -> list[dict]:
    """Decide again the labels made since `since` that rested on labels an undo has taken
    away: `taught` is [(payment, category)]. A label rests on them when its recorded
    evidence names one, or no answer for its remembered payee says it without them. What
    waits for these payees is asked again too: it may have waited because of them. A label
    with no such record is left alone, as are the restored payments, the user's own labels
    and closed months."""
    if not taught:
        return []
    undone = [t for t, _ in taught]
    where, of_payee = _payees_of(conn, undone)
    rested = dict.fromkeys(_rested_by_retrieval(conn, undone, since) + _lost_their_answer(
        conn, f"{where} AND a.annotated_at >= ? AND a.category IN (SELECT value FROM json_each(?))",
        (*of_payee, since, json.dumps([category for _, category in taught]))))
    # A payment that an undo gave back stays as it was given back.
    waiting = [t for t in _waiting(
        conn, f"{where} AND t.id NOT IN (SELECT l.transaction_id FROM change_log l JOIN change_sets s "
        "ON s.id = l.change_set_id WHERE s.status = 'reverted' AND l.transaction_id IS NOT NULL)", of_payee,
    ) if t not in rested]
    return [
        row for ids, withdrawn in ((list(rested), True), (waiting, False))
        for row in reevaluate_machine_labels(
            conn, [t for t in ids if t not in set(restored)], reason="undo", withdrawn=withdrawn,
            record=changes.carrying)
    ]


def rescore_review_queue(conn: sqlite3.Connection) -> list[dict]:
    """Re-decide every guess below the review bar, and every payment with no label
    yet, skipped ones included: knowledge gained since they were annotated may now
    settle them."""
    return reevaluate_machine_labels(conn, _waiting(conn), reason="rescore")


def reevaluate_after_policy_change(conn: sqlite3.Connection) -> list[dict]:
    """Re-decide what a policy change can affect: everything that waits, and every
    label a policy made. Rule stages only, no retrieval."""
    candidates = list(dict.fromkeys(_waiting(conn) + _labeled(conn, frozenset({"policy"}), "1", ())))
    return reevaluate_machine_labels(conn, candidates, reason="policy", retrieval=False)
