// Facts the API does not show but the migrations in a release act on: every column
// of every label (migration 036 fills the category ids the old demo seeder left
// empty; 044 rebuilds the table), each skipped payment's snooze time (migration 035 moves it from
// the annotation to the payment), and the schema itself: which migrations have
// run, what the tables and columns they add hold, and the start count of each
// sorting job (migration 040). They are read straight from the SQLite file, with
// the server stopped, through Python's own sqlite3. With them come the months the user
// closed, as stored, what the database does with a write into each (migration 046), the
// statements in the bin, the list of changes (migration 048), who may reach the ledger from
// outside (migration 050) and what Ask AI has stored (migrations 054 and 055).
import { execFileSync } from 'node:child_process'
import path from 'node:path'

const SCRIPT = `
import hashlib, json, sqlite3, sys
conn = sqlite3.connect("file:" + sys.argv[1] + "?mode=ro", uri=True)
def columns(table):
    return {row[1] for row in conn.execute("PRAGMA table_info(" + table + ")")}
# Every column of every label (migration 044 rebuilds the table that holds them, 036
# fills the category ids), in the order the table has them, as the file stores them.
LABEL_COLUMNS = (
    "id", "transaction_id", "merchant", "category", "subcategory", "tags", "confidence", "source",
    "original_source", "category_id", "subcategory_id", "reasoning", "annotated_at", "no_teach",
)
wanted = [c for c in LABEL_COLUMNS if c in columns("annotations")]
ids = [
    dict(zip(wanted, row))
    for row in conn.execute("SELECT " + ", ".join(wanted) + " FROM annotations ORDER BY transaction_id")
]
# Before migration 035 the snooze lives on the annotation, after it on the payment.
if "review_snoozed_at" in columns("transactions"):
    sql = "SELECT id, review_snoozed_at FROM transactions WHERE review_snoozed_at IS NOT NULL"
else:
    sql = "SELECT transaction_id, review_snoozed_at FROM annotations WHERE review_snoozed_at IS NOT NULL"
snoozed = [{"transaction_id": row[0], "review_snoozed_at": row[1]} for row in conn.execute(sql)]
# The schema: migrations run, rows in the tables that hold what the user types
# (None where the table does not exist yet), the columns that later migrations add
# (a column the release does not have yet is simply not listed), and how many times
# each sorting job has been started (migration 040; None before it exists), and the triggers that lock a closed month.
tables = {}
for name in ("payee_names", "review_undo", "accounts", "transfer_unpaired", "import_layouts", "month_closes", "month_events", "statement_bin", "change_sets", "change_log", "assistant_permissions", "chat_conversations", "chat_messages", "chat_checks"):
    exists = conn.execute("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", (name,)).fetchone()
    tables[name] = conn.execute("SELECT COUNT(*) FROM " + name).fetchone()[0] if exists else None
added = [
    table + "." + column
    for table, column in (
        ("transactions", "display_name"),
        ("transactions", "user_note"),
        ("annotation_jobs", "transaction_ids"),
        ("annotation_jobs", "attempts"),
        ("statements", "account_id"),
        ("statements", "printed_start"),
        ("statements", "printed_end"),
        ("statements", "rows_in_file"),
        ("statements", "rows_added"),
        ("statements", "balance_checked"),
        ("statements", "balance_consistent"),
        ("annotations", "no_teach"),
        ("change_sets", "conversation_id"),
        ("change_sets", "decided_by"),
        ("change_sets", "consequence"),
        ("change_sets", "result_json"),
        ("change_sets", "error"),
        ("chat_messages", "trace_json"),
    )
    if column in columns(table)
]
if "attempts" in columns("annotation_jobs"):
    attempts = [{"id": row[0], "attempts": row[1]} for row in conn.execute("SELECT id, attempts FROM annotation_jobs")]
else:
    attempts = [{"id": row[0], "attempts": None} for row in conn.execute("SELECT id FROM annotation_jobs")]
# The triggers that lock a closed month (migration 046): their names, sorted, none before it.
locks = sorted(
    row[0] for row in conn.execute("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'lock_closed_%'")
)
schema = {
    "lockTriggers": locks,
    "appliedMigrations": sorted(row[0].removesuffix(".sql") for row in conn.execute("SELECT version FROM schema_migrations")),
    "tableRows": tables,
    "addedColumns": added,
    "jobAttempts": attempts,
}
# The months the user closed and the log of closes and reopens, empty where the release has neither.
closed, events = [], []
if tables["month_closes"] is not None:
    closed = [
        {"id": month, "closed_at": at, "summary": json.loads(summary)}
        for month, at, summary in conn.execute("SELECT month, closed_at, summary FROM month_closes ORDER BY month")
    ]
    events = [
        {"id": str(row[0]), "month": row[1], "event": row[2], "at": row[3]}
        for row in conn.execute("SELECT id, month, event, at FROM month_events ORDER BY id")
    ]

# What the change list holds (migration 048), every column as stored, and the bin it is filled from.
# A bin row's saved rows are compared by their hash: an upgrade may not rewrite them.
changes, binned = [], []
if tables["change_sets"] is not None:
    cursor = conn.execute("SELECT * FROM change_sets ORDER BY id")
    names = [d[0] for d in cursor.description]
    changes = [dict(zip(names, row)) for row in cursor]
if tables["statement_bin"] is not None:
    binned = [
        {
            "id": statement_id, "account_label": label, "span": span, "payments": payments, "deleted_at": at,
            "contents": hashlib.sha256(contents.encode()).hexdigest(),
        }
        for statement_id, label, span, payments, at, contents in conn.execute(
            "SELECT statement_id, account_label, span, payments, deleted_at, contents FROM statement_bin ORDER BY statement_id"
        )
    ]

# What the app has learned: the answer counts behind its confidence, every column as stored, and
# how many transactions have a matching vector (read from the vector table's own list of rows,
# which needs no extension).
def table(name):
    return conn.execute("SELECT 1 FROM sqlite_master WHERE name = ?", (name,)).fetchone() is not None
feedback = []
if table("feedback_stats"):
    cursor = conn.execute("SELECT * FROM feedback_stats ORDER BY source, category")
    names = [d[0] for d in cursor.description]
    feedback = [dict(zip(names, row)) for row in cursor]
vectors = 0
if table("vec_items_rowids"):
    vectors = conn.execute("SELECT COUNT(*) FROM vec_items_rowids WHERE id IN (SELECT id FROM transactions)").fetchone()[0]

# The lock, tried on a copy in memory: one write per thing a closed month protects, and two that
# must still go through. The answer is "written", the message it was refused with, or "no row"
# when the ledger has nothing to try it on.
def attempts(month):
    copy = sqlite3.connect(":memory:", isolation_level=None)
    conn.backup(copy)
    inside = "IN (SELECT id FROM transactions WHERE substr(txn_date, 1, 7) = '" + month + "')"
    outside = inside.replace(" = ", " <> ").replace("WHERE ", "WHERE substr(txn_date, 1, 7) NOT IN (SELECT month FROM month_closes) AND ")
    rows = {
        "transactions": "id " + inside,
        "annotations": "transaction_id " + inside,
        "transaction_links": "(txn_a " + inside + " OR txn_b " + inside + ")",
        "transaction_group_members": "transaction_id " + inside,
    }
    def answer(table, where, sql):
        if copy.execute("SELECT 1 FROM " + table + " WHERE " + where).fetchone() is None:
            return "no row"
        copy.execute("BEGIN")
        try:
            return "written" if copy.execute(sql).rowcount > 0 else "nothing written"
        except sqlite3.Error as error:
            return str(error)
        finally:
            if copy.in_transaction:
                copy.execute("ROLLBACK")
    out = {}
    def update(name, table, change, where=None):
        where = where or rows[table]
        out[name] = answer(table, where, "UPDATE " + table + " SET " + change + " WHERE " + where)
    for table, where in rows.items():
        # The same row again: the lock answers before the table's own rule against duplicates does.
        out[table + " insert"] = answer(table, where, "INSERT INTO " + table + " SELECT * FROM " + table + " WHERE " + where + " LIMIT 1")
        out[table + " delete"] = answer(table, where, "DELETE FROM " + table + " WHERE " + where)
    update("payment amount", "transactions", "amount = amount + 1")
    update("payment direction", "transactions", "debit_credit = CASE debit_credit WHEN 'debit' THEN 'credit' ELSE 'debit' END")
    update("payment moved out", "transactions", "txn_date = '1999-01-01'")
    update("payment moved in", "transactions", "txn_date = '" + month + "-01'", "id " + outside)
    update("label category", "annotations", "category_id = NULL")
    update("label subcategory", "annotations", "subcategory_id = NULL")
    update("label source", "annotations", "source = 'imported'")
    update("pair kind", "transaction_links", "link_type = 'refund'")
    update("group member kind", "transaction_group_members", "txn_type = 'event'")
    update("allowed: payment name", "transactions", "display_name = 'Renamed'")
    update("allowed: open month", "transactions", "amount = amount + 1", "id " + outside)
    copy.close()
    return out

# Who may reach the ledger from outside (migration 050 and the settings beside it): the stored
# access mode and token hash, and every "always allow". The token hash is never printed.
access = {"mode": None, "hasToken": False, "permissions": []}
if table("app_settings"):
    settings = dict(conn.execute("SELECT key, value FROM app_settings WHERE key IN ('assistant_mode', 'assistant_token_hash')"))
    access["mode"], access["hasToken"] = settings.get("assistant_mode"), "assistant_token_hash" in settings
if table("assistant_permissions"):
    access["permissions"] = [list(row) for row in conn.execute("SELECT action, origin FROM assistant_permissions ORDER BY id")]

# What Ask AI keeps beside its tables: the settings the person has made for it (their agreement
# to an online model among them), and how many answers hold a record of what was sent.
ask_ai = {"settings": [], "traces": 0}
if table("app_settings"):
    ask_ai["settings"] = [row[0] for row in conn.execute("SELECT key FROM app_settings WHERE key LIKE 'chat!_%' ESCAPE '!' ORDER BY key")]
if tables["chat_messages"] is not None:
    ask_ai["traces"] = conn.execute("SELECT COUNT(*) FROM chat_messages WHERE trace_json IS NOT NULL").fetchone()[0]

lock = {row["id"]: attempts(row["id"]) for row in closed}
print(json.dumps({"askAi": ask_ai, "assistant": access, "changeSets": changes, "statementBin": binned, "closedMonths": closed, "monthEvents": events, "lock": lock, "annotationRows": ids, "snoozedAt": snoozed, "schema": schema, "feedbackStats": feedback, "matchingVectors": vectors}, sort_keys=True))
`

/** @param {string} dataDir the folder that holds finance.db; the server using it must be stopped */
export function storedColumns(dataDir) {
  const out = execFileSync('uv', ['run', '--no-project', 'python', '-I', '-c', SCRIPT, path.join(dataDir, 'finance.db')], {
    encoding: 'utf8',
  })
  return JSON.parse(out)
}

/** The facts an undone delete has to bring back that the API does not show. */
export function learned(dataDir) {
  const { feedbackStats, matchingVectors } = storedColumns(dataDir)
  return { feedbackStats, matchingVectors }
}
