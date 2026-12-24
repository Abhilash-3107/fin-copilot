-- A label that teaches nothing about its payee: one approval over several payees is weak
-- evidence about each (actions/write_common.bulk_guard). A later answer clears it.
ALTER TABLE annotations ADD COLUMN no_teach INTEGER NOT NULL DEFAULT 0;
