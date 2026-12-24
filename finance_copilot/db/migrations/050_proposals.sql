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

-- "Always allow": one kind of change, for one front door. No conversation: always.
CREATE TABLE assistant_permissions (
    id              TEXT PRIMARY KEY,
    action          TEXT NOT NULL,
    origin          TEXT NOT NULL CHECK(origin IN ('mcp', 'chat')),
    conversation_id TEXT CHECK(conversation_id IS NULL OR origin = 'chat'),
    created_at      TIMESTAMP NOT NULL DEFAULT (datetime('now')),
    last_used_at    TIMESTAMP
);

CREATE UNIQUE INDEX idx_assistant_permissions ON assistant_permissions(action, origin, COALESCE(conversation_id, ''));
