-- The model check: the last finished one for each model the app has been connected to.
-- Never the key.
CREATE TABLE chat_checks (
    provider      TEXT NOT NULL,
    address       TEXT NOT NULL,
    model         TEXT NOT NULL,
    suite_version INTEGER NOT NULL,
    right_count   INTEGER NOT NULL,
    total         INTEGER NOT NULL,
    serious       INTEGER NOT NULL,
    -- Whether what was sent left this computer.
    hosted        INTEGER NOT NULL,
    -- JSON: the questions missed, with what was answered and why that is wrong.
    details       TEXT NOT NULL,
    checked_at    TEXT NOT NULL,
    PRIMARY KEY (provider, address, model, suite_version)
);
