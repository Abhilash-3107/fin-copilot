"""Canonical annotation-source taxonomy.

Every annotation carries a `source` naming the stage that produced it. Several
subsystems partition those sources three ways, and before this module each kept
its own copy of the list - they had already drifted ("model" appearing in some
lists but not others). This module is the single source of truth; it imports
nothing from the pipeline so any layer can depend on it without a cycle.

- TRUSTED: labels trustworthy enough to seed learning at full weight (human
  edits, deterministic rules, imports, and a pair: a fact two statements agree
  on). Machine guesses are downweighted so a recurring mislabel can't bootstrap
  its own bad prior.
- MACHINE: machine-produced labels eligible to be overwritten by "apply to
  similar" (a human decision propagates onto them). Never includes human sources.
- MODEL: sources whose outcomes feed calibration. Corrections/confirmations to
  any of these tune thresholds, even where only some are dampened today.
"""
from __future__ import annotations

# Deterministic or human-verified; full weight in every learning loop. user_rule
# is a rule the user wrote, so it is both.
TRUSTED_SOURCES: frozenset[str] = frozenset({"manual", "rule", "user_rule", "imported", "pair"})

# Labels a human authored or vouched for: the only ones that may promote a
# learned rule or count as the user's own history for a payee. A pair is not
# here: two statements agreeing says this one payment moved between the user's
# accounts, not that every payment to that payee does.
VERIFIED_SOURCES: frozenset[str] = frozenset({"manual", "imported"})

# Labels that are the user's own work: typed, imported from their file, or from
# a rule they wrote (a rule, a deterministic bank-text match, is not the user's).
# A payment merged into another keeps these over any machine label; pairing never
# overrides one in a category other than Self Transfers, and a payment carrying
# one is never pulled into Teach Me because of a transfer candidate: it is the
# user's intent.
USER_LABEL_SOURCES: frozenset[str] = VERIFIED_SOURCES | {"user_rule"}

# Machine-produced labels that "apply to similar" may overwrite.
# A review policy is the user's rule of thumb, not a fact about the payee, so
# its labels are machine labels: re-decided when policies change, never trusted.
MACHINE_SOURCES: frozenset[str] = frozenset({"llm", "rag_prompted", "rag_direct", "learned_rule", "policy"})

# What the app may decide again while it waits to be checked: a machine label, and a
# built-in rule's own guess. A built-in rule that is sure is never below the review bar.
GUESS_SOURCES: frozenset[str] = MACHINE_SOURCES | {"rule"}

# Sources whose corrections/confirmations are recorded as calibration feedback.
# rule, user_rule and learned_rule ride along so their thresholds and bad donors
# (or a user rule that catches the wrong transactions) surface too.
MODEL_SOURCES: frozenset[str] = MACHINE_SOURCES | {"rule", "user_rule"}

# Sources that can appear in the low-confidence review queue. Includes the legacy
# "model" value from pre-split annotations still present in long-lived databases.
REVIEWABLE_SOURCES: frozenset[str] = MODEL_SOURCES | {"model"}

# "pair" (db/queries/transfers.py) is in TRUSTED_SOURCES only. It is not VERIFIED
# (above), not MACHINE (apply-to-similar and every re-evaluation must never
# overwrite it, so the sorting pipeline cannot re-decide a pair), not MODEL (no
# calibration feedback: it is not a guess) and not REVIEWABLE (Teach Me never asks
# about it; only Unpair undoes it).
