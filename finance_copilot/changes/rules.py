"""Which tables a change records, how a row of each is told apart, and which columns mean
something only together. Everything a new migration may have to say is in this file."""
from __future__ import annotations

# The tables whose writes a change records. Columns and keys are read from the database, so
# a new column needs nothing here; a new table goes on one of these two lists (a test fails
# until it does).
TRACKED = (
    "transactions", "annotations", "transaction_links", "transfer_unpaired",
    "transaction_groups", "transaction_group_members", "people", "payee_names", "user_rules",
    "review_policies", "learned_rule_suppressions", "categories", "taxonomy_dismissals",
    "accounts", "statements", "import_layouts", "month_closes", "feedback_stats",
)

# vec_items and its shadow tables are covered by the prefix in is_recorded.
NOT_RECORDED = (
    "annotation_jobs", "app_settings",               # jobs and settings
    "embedding_meta", "vec_items",                   # embeddings: derived from the text
    "statement_bin",                                 # deleting a statement is undone by put-back
    "month_events",                                  # a history: undo appends to it
    "assistant_permissions",                         # who may do what, not the ledger
    "chat_conversations", "chat_messages", "chat_checks",  # what was asked and answered
    "change_sets", "change_log",                     # the records themselves
    "schema_migrations",
)

# A transaction has one label (annotations.transaction_id is UNIQUE), so that is what a
# label row is. Removing a label and writing another is then one row changing.
KEYS = {"annotations": ("transaction_id",)}

# Tables whose rows also keep their place (rowid): a statement's transactions are read in
# that order within a day, so one put back has to land where it was.
ROWID_KEPT = frozenset({"transactions"})

# Columns that only say when. They never make a change, and never stop an undo.
CLOCK_COLUMNS = frozenset(
    {"annotated_at", "updated_at", "created_at", "dismissed_at", "closed_at", "uploaded_at"}
)

# Columns that are one decision. A change that touched one of a group can be undone only
# while all of the group are as it left them: confirming a guess changes who decided, a
# later correction changes what was decided, and putting the old "who" back on the new
# "what" would turn the person's own label into a guess. Merchant and tags stand alone.
TOGETHER: dict[str, tuple[frozenset[str], ...]] = {
    "annotations": (frozenset({
        "category", "category_id", "subcategory", "subcategory_id",
        "source", "confidence", "original_source", "reasoning", "no_teach",
    }),),
    "user_rules": (frozenset({"category_id", "subcategory_id"}),),
    "review_policies": (frozenset({"category_id", "subcategory_id"}),),
}

# Counters are added to and subtracted from; they are never compared and never conflict.
COUNTERS = {"feedback_stats": ("confirmed", "refined", "corrected")}


def is_recorded(table: str) -> bool | None:
    """True for a tracked table, False for one left out on purpose, None for one that is on
    neither list."""
    if table in TRACKED:
        return True
    if table in NOT_RECORDED or table.startswith(("vec_items", "sqlite_")):
        return False
    return None


def watched(table: str, changed: set[str]) -> set[str]:
    """The columns that must be as the change left them, given the ones it changed."""
    found = set(changed)
    for group in TOGETHER.get(table, ()):
        if found & group:
            found |= group
    return found - CLOCK_COLUMNS
