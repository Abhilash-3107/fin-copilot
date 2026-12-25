-- Ask AI: conversations and their messages. With saving off the same two tables live in
-- memory instead (chat/store.py, which runs this file there too).
CREATE TABLE chat_conversations (
    id           TEXT PRIMARY KEY,
    title        TEXT NOT NULL DEFAULT '',
    mode         TEXT NOT NULL CHECK(mode IN ('ask', 'answer')),
    -- JSON: what each name a hosted model was given stands for, {n: an amount or a text}.
    amount_names TEXT NOT NULL DEFAULT '{}',
    created_at   TEXT NOT NULL,
    updated_at   TEXT NOT NULL
);

CREATE TABLE chat_messages (
    id              TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL REFERENCES chat_conversations(id) ON DELETE CASCADE,
    role            TEXT NOT NULL CHECK(role IN ('user', 'assistant')),
    -- What the person reads: the question, or the answer with its figures.
    text            TEXT NOT NULL,
    -- JSON: what the model wrote and called and what it was given back, with real figures.
    turn_json       TEXT,
    -- JSON: the answer's figures, steps and blocks, as the screen shows them.
    shown_json      TEXT,
    stopped         TEXT,
    -- JSON: what the answer used (chat/measure.py). Null unless developer mode was on.
    trace_json      TEXT,
    created_at      TEXT NOT NULL
);

CREATE INDEX idx_chat_messages ON chat_messages(conversation_id);
