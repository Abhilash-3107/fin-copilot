-- Migration 047: the statement bin.
--
-- Deleting a statement moves it here with everything attached to it, and it can be
-- put back for 30 days (db/queries/statement_bin.py). The rows leave the live tables,
-- so no query has to remember to leave a deleted statement out. `contents` is JSON:
-- the rows as they were, by column name, so a later migration that adds a column to
-- one of those tables needs no change here.
CREATE TABLE statement_bin (
    statement_id  TEXT PRIMARY KEY,
    deleted_at    TIMESTAMP NOT NULL DEFAULT (datetime('now')),
    account_label TEXT NOT NULL,
    span          TEXT NOT NULL,
    payments      INTEGER NOT NULL,
    contents      TEXT NOT NULL
);
