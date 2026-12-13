-- Migration 046: closing a month.
--
-- month_closes holds one row per closed month: when it was closed and the JSON
-- summary written at that moment (a snapshot, so the month reads the same later).
-- month_events is the log of closes and reopens. Only 'closed' is stored; "ready"
-- is computed from the ledger (db/queries/months.py).
--
-- The lock is enforced here, in the database, so every write path is covered
-- (the pipeline, rules, jobs, future code), not only the routes that remember to
-- check. A blocked write aborts with the message 'month_closed'; the API turns
-- that into a 409 (api/errors.py). What a closed month protects is its figures:
-- which payments exist, their amount, date and direction, their category and
-- source, the pairs and links that net them, and which group a payment is in and as
-- what (insights nets group refunds and shares against spend, so membership moves a
-- month's figures). Words (payee names, notes, category renames), tags, snoozes and the
-- people and labels on a membership stay editable.
--
-- Any later migration that recreates transactions, annotations or
-- transaction_links must recreate these triggers: tests/test_month_state.py
-- fails when one is missing.
CREATE TABLE month_closes (
    month     TEXT PRIMARY KEY CHECK(month GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]'),
    closed_at TIMESTAMP NOT NULL DEFAULT (datetime('now')),
    summary   TEXT NOT NULL
);

CREATE TABLE month_events (
    id    INTEGER PRIMARY KEY,
    month TEXT NOT NULL,
    event TEXT NOT NULL CHECK(event IN ('close','reopen')),
    at    TIMESTAMP NOT NULL DEFAULT (datetime('now'))
);

CREATE TRIGGER lock_closed_transactions_insert
BEFORE INSERT ON transactions
WHEN substr(NEW.txn_date, 1, 7) IN (SELECT month FROM month_closes)
BEGIN
    SELECT RAISE(ABORT, 'month_closed');
END;

CREATE TRIGGER lock_closed_transactions_delete
BEFORE DELETE ON transactions
WHEN substr(OLD.txn_date, 1, 7) IN (SELECT month FROM month_closes)
BEGIN
    SELECT RAISE(ABORT, 'month_closed');
END;

CREATE TRIGGER lock_closed_transactions_update
BEFORE UPDATE OF txn_date, amount, debit_credit ON transactions
WHEN substr(OLD.txn_date, 1, 7) IN (SELECT month FROM month_closes)
  OR substr(NEW.txn_date, 1, 7) IN (SELECT month FROM month_closes)
BEGIN
    SELECT RAISE(ABORT, 'month_closed');
END;

CREATE TRIGGER lock_closed_annotations_insert
BEFORE INSERT ON annotations
WHEN (SELECT substr(txn_date, 1, 7) FROM transactions WHERE id = NEW.transaction_id)
     IN (SELECT month FROM month_closes)
BEGIN
    SELECT RAISE(ABORT, 'month_closed');
END;

CREATE TRIGGER lock_closed_annotations_delete
BEFORE DELETE ON annotations
WHEN (SELECT substr(txn_date, 1, 7) FROM transactions WHERE id = OLD.transaction_id)
     IN (SELECT month FROM month_closes)
BEGIN
    SELECT RAISE(ABORT, 'month_closed');
END;

CREATE TRIGGER lock_closed_annotations_update
BEFORE UPDATE OF category_id, subcategory_id, source, transaction_id ON annotations
WHEN (SELECT substr(txn_date, 1, 7) FROM transactions WHERE id = OLD.transaction_id)
     IN (SELECT month FROM month_closes)
  OR (SELECT substr(txn_date, 1, 7) FROM transactions WHERE id = NEW.transaction_id)
     IN (SELECT month FROM month_closes)
BEGIN
    SELECT RAISE(ABORT, 'month_closed');
END;

CREATE TRIGGER lock_closed_links_insert
BEFORE INSERT ON transaction_links
WHEN (SELECT substr(txn_date, 1, 7) FROM transactions WHERE id = NEW.txn_a) IN (SELECT month FROM month_closes)
  OR (SELECT substr(txn_date, 1, 7) FROM transactions WHERE id = NEW.txn_b) IN (SELECT month FROM month_closes)
BEGIN
    SELECT RAISE(ABORT, 'month_closed');
END;

CREATE TRIGGER lock_closed_links_delete
BEFORE DELETE ON transaction_links
WHEN (SELECT substr(txn_date, 1, 7) FROM transactions WHERE id = OLD.txn_a) IN (SELECT month FROM month_closes)
  OR (SELECT substr(txn_date, 1, 7) FROM transactions WHERE id = OLD.txn_b) IN (SELECT month FROM month_closes)
BEGIN
    SELECT RAISE(ABORT, 'month_closed');
END;

CREATE TRIGGER lock_closed_links_update
BEFORE UPDATE OF txn_a, txn_b, link_type ON transaction_links
WHEN (SELECT substr(txn_date, 1, 7) FROM transactions WHERE id = OLD.txn_a) IN (SELECT month FROM month_closes)
  OR (SELECT substr(txn_date, 1, 7) FROM transactions WHERE id = OLD.txn_b) IN (SELECT month FROM month_closes)
  OR (SELECT substr(txn_date, 1, 7) FROM transactions WHERE id = NEW.txn_a) IN (SELECT month FROM month_closes)
  OR (SELECT substr(txn_date, 1, 7) FROM transactions WHERE id = NEW.txn_b) IN (SELECT month FROM month_closes)
BEGIN
    SELECT RAISE(ABORT, 'month_closed');
END;

CREATE TRIGGER lock_closed_group_members_insert
BEFORE INSERT ON transaction_group_members
WHEN (SELECT substr(txn_date, 1, 7) FROM transactions WHERE id = NEW.transaction_id)
     IN (SELECT month FROM month_closes)
BEGIN
    SELECT RAISE(ABORT, 'month_closed');
END;

CREATE TRIGGER lock_closed_group_members_delete
BEFORE DELETE ON transaction_group_members
WHEN (SELECT substr(txn_date, 1, 7) FROM transactions WHERE id = OLD.transaction_id)
     IN (SELECT month FROM month_closes)
BEGIN
    SELECT RAISE(ABORT, 'month_closed');
END;

CREATE TRIGGER lock_closed_group_members_update
BEFORE UPDATE OF txn_type, transaction_id, group_id ON transaction_group_members
WHEN (SELECT substr(txn_date, 1, 7) FROM transactions WHERE id = OLD.transaction_id)
     IN (SELECT month FROM month_closes)
  OR (SELECT substr(txn_date, 1, 7) FROM transactions WHERE id = NEW.transaction_id)
     IN (SELECT month FROM month_closes)
BEGIN
    SELECT RAISE(ABORT, 'month_closed');
END;
