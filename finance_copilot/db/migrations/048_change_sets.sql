-- Change sets: every edit the app makes through an action, and what it takes to undo it.
-- `change_log` holds one entry per changed row (finance_copilot/changes/).

CREATE TABLE change_sets (
    id           TEXT PRIMARY KEY,
    action       TEXT NOT NULL,
    input_json   TEXT NOT NULL,
    summary      TEXT NOT NULL,
    actor        TEXT NOT NULL,
    status       TEXT NOT NULL CHECK(status IN ('pending','applied','cancelled','expired','stale','reverted')),
    -- How many transactions it changed, kept so the list still says so.
    transactions INTEGER NOT NULL DEFAULT 0,
    created_at   TIMESTAMP NOT NULL DEFAULT (datetime('now')),
    decided_at   TIMESTAMP,
    reverted_at  TIMESTAMP,
    expires_at   TIMESTAMP,
    fingerprint  TEXT,
    -- JSON: what the action noted about how it left things, for its check_undo.
    remember_json TEXT,
    -- 1 once everything it was about has been deleted for good. Nothing it said is kept and
    -- it is not listed; that it was made still counts for what a restore point would lose.
    forgotten    INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE change_log (
    id             INTEGER PRIMARY KEY,
    change_set_id  TEXT NOT NULL REFERENCES change_sets(id) ON DELETE CASCADE,
    table_name     TEXT NOT NULL,
    row_id         TEXT NOT NULL,   -- JSON of the row's key
    transaction_id TEXT,
    before_json    TEXT,            -- the whole row; NULL when the change added it
    after_json     TEXT,            -- the changed columns (the whole row when added); NULL when removed
    -- 1 for a row only the follow-up work touched (decided again after the edit).
    followed       INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX idx_change_log_set ON change_log(change_set_id);
CREATE INDEX idx_change_log_row ON change_log(table_name, row_id);
CREATE INDEX idx_change_log_transaction ON change_log(transaction_id);

-- Statements deleted before this upgrade are in the list too.
INSERT INTO change_sets (id, action, input_json, summary, actor, status, transactions, created_at, decided_at)
SELECT 'bin_' || statement_id,
       'delete_statement',
       json_object('statement_id', statement_id),
       'Deleted ' || account_label || ' (' || span || '), ' || payments ||
           CASE payments WHEN 1 THEN ' transaction' ELSE ' transactions' END,
       'ui',
       'applied',
       payments,
       deleted_at,
       deleted_at
FROM statement_bin
ORDER BY deleted_at, rowid;
