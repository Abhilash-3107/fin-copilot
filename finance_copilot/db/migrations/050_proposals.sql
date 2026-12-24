-- Proposals and permissions: what an assistant asks for, who decided it and how it ended.
ALTER TABLE change_sets ADD COLUMN conversation_id TEXT;
ALTER TABLE change_sets ADD COLUMN decided_by TEXT CHECK(decided_by IN ('person', 'permission'));
ALTER TABLE change_sets ADD COLUMN consequence TEXT;
-- JSON: what the action answered, so whoever asked learns the ids of what it made.
ALTER TABLE change_sets ADD COLUMN result_json TEXT;
-- Why it did not happen. A declined change has none; a `cancelled` one with a reason failed.
ALTER TABLE change_sets ADD COLUMN error TEXT;
-- A proposal is compared row by row now.
ALTER TABLE change_sets DROP COLUMN fingerprint;

-- "Always allow": one kind of change to one payee, person, group or rule, for one front
-- door. No conversation: always. `subjects` is what it is for, by id and never by name:
-- a JSON list of [kind, id].
CREATE TABLE assistant_permissions (
    id              TEXT PRIMARY KEY,
    action          TEXT NOT NULL,
    origin          TEXT NOT NULL CHECK(origin IN ('mcp', 'chat')),
    subjects        TEXT NOT NULL,
    conversation_id TEXT CHECK(conversation_id IS NULL OR origin = 'chat'),
    created_at      TIMESTAMP NOT NULL DEFAULT (datetime('now')),
    last_used_at    TIMESTAMP
);

CREATE UNIQUE INDEX idx_assistant_permissions ON assistant_permissions(
    action, origin, subjects, COALESCE(conversation_id, ''));

-- As in 048, for bin rows that have lost their change since: removing the sample data used
-- to empty the list of changes and leave the bin.
INSERT INTO change_sets (id, action, input_json, summary, actor, status, transactions, created_at, decided_at)
SELECT 'bin_' || b.statement_id ||
           CASE WHEN EXISTS (SELECT 1 FROM change_sets c WHERE c.id = 'bin_' || b.statement_id)
                THEN '_again' ELSE '' END,
       'delete_statement',
       json_object('statement_id', b.statement_id),
       'Deleted ' || b.account_label || ' (' || b.span || '), ' || b.payments ||
           CASE b.payments WHEN 1 THEN ' transaction' ELSE ' transactions' END,
       'ui',
       'applied',
       b.payments,
       b.deleted_at,
       b.deleted_at
FROM statement_bin b
WHERE NOT EXISTS (
    SELECT 1 FROM change_sets c
    WHERE c.action = 'delete_statement' AND c.status = 'applied'
      AND json_extract(c.input_json, '$.statement_id') = b.statement_id)
ORDER BY b.deleted_at, b.rowid;
