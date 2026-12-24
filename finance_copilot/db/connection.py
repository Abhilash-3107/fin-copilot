"""SQLite connection setup, sqlite-vec extension loading, and the migration runner."""
from __future__ import annotations

import sqlite3
import unicodedata
from collections.abc import Callable, Collection, Iterator
from contextlib import closing, contextmanager
from pathlib import Path

MIGRATIONS_DIR = Path(__file__).parent / "migrations"

# Migrations that predate the schema_migrations table. Databases created by the
# old runner already have all of these applied, so when we encounter a DB with
# tables but no schema_migrations rows, we baseline these as applied.
_PRE_TRACKING_MIGRATIONS = frozenset({
    "001_initial.sql",
    "002_links.sql",
    "003_people.sql",
    "004_member_type.sql",
    "005_drop_group_type.sql",
    "006_seed_categories.sql",
    "007_expand_annotation_source.sql",
    "008_feedback_stats.sql",
    "009_add_reimbursement_category.sql",
})


def fold(value: str | None) -> str | None:
    """Text as a search compares it: capital and small letters alike in every script, and
    an accented letter the same whether it was stored as one character or two. SQLite's own
    LOWER() and LIKE only know a-z."""
    if value is None:
        return None
    text = str(value)
    if text.isascii():
        return text.lower()
    return unicodedata.normalize("NFC", unicodedata.normalize("NFC", text).casefold())


def _register_functions(conn: sqlite3.Connection) -> None:
    """The SQL functions the queries use. Every connection gets them, from
    get_connection or, for one opened elsewhere, from init_db."""
    conn.create_function("fold", 1, fold, deterministic=True)
    # What the change recorder's triggers call. Registered once, here, because SQLite
    # refuses to register a function while the connection has a query still open.
    key = id(conn)
    conn.create_function("fc_record", -1, lambda *values: RECORDING[key](*values))


def get_connection(db_path: str | None = None) -> sqlite3.Connection:
    """Open a SQLite connection, load sqlite-vec, enable WAL and foreign keys."""
    from finance_copilot.config import settings

    path = db_path or settings.db_path
    Path(path).parent.mkdir(parents=True, exist_ok=True)

    conn = sqlite3.connect(path, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    _register_functions(conn)

    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA foreign_keys=ON")
    conn.execute("PRAGMA busy_timeout=5000")

    try:
        import sqlite_vec
        conn.enable_load_extension(True)
        sqlite_vec.load(conn)
        conn.enable_load_extension(False)
    except Exception:
        pass  # sqlite-vec unavailable (e.g. unit test environments without the extension)

    return conn


# Where each connection's recorded rows go while a change is being recorded, by id().
RECORDING: dict[int, Callable[..., None]] = {}

# Connections making a change (finance_copilot/changes/recorder.py), by id().
IN_CHANGE: set[int] = set()


@contextmanager
def write_transaction(conn: sqlite3.Connection) -> Iterator[None]:
    """Hold the write lock from before a check until the write is committed.

    SQLite serialises writes, not a read followed by a write across two
    connections: two requests can both see "no duplicate" and both insert.
    BEGIN IMMEDIATE takes the lock first, so the second request waits
    (busy_timeout) and then sees the first one's row. Commits on success and
    rolls back if the block raises (a refused duplicate, say).

    Inside a change, which holds the lock and commits, the block is a savepoint of it.
    """
    if id(conn) in IN_CHANGE:
        conn.execute("SAVEPOINT fc_nested")
        try:
            yield
        except BaseException:
            conn.execute("ROLLBACK TO fc_nested")
            conn.execute("RELEASE fc_nested")
            raise
        conn.execute("RELEASE fc_nested")
        return
    if conn.in_transaction:
        conn.commit()  # BEGIN IMMEDIATE has to be the first statement of its transaction
    conn.execute("BEGIN IMMEDIATE")
    try:
        yield
        conn.commit()
    except BaseException:
        conn.rollback()
        raise


def _strip_comments(stmt: str) -> str:
    return "\n".join(
        ln for ln in stmt.splitlines() if not ln.strip().startswith("--")
    ).strip()


def _iter_statements(sql: str):
    """Split a migration file into complete SQL statements, comment lines removed.

    Uses sqlite3.complete_statement so semicolons inside string literals or
    trigger bodies don't break statements apart.
    """
    buffer = ""
    for line in sql.splitlines(keepends=True):
        buffer += line
        if sqlite3.complete_statement(buffer):
            stmt = _strip_comments(buffer)
            if stmt:
                yield stmt
            buffer = ""
    tail = _strip_comments(buffer)  # trailing statement without a semicolon
    if tail:
        yield tail


def _has_vec(conn: sqlite3.Connection) -> bool:
    try:
        conn.execute("SELECT vec_version()")
        return True
    except sqlite3.OperationalError:
        return False


def init_db(conn: sqlite3.Connection, only: Collection[str] | None = None) -> None:
    """Apply pending migrations exactly once each, tracked in schema_migrations; with `only`,
    none but those.

    Each migration file runs inside a transaction: it either applies fully and is
    recorded, or rolls back and raises. Statements touching the vec_items virtual
    table are skipped when the sqlite-vec extension is unavailable.
    """
    _register_functions(conn)
    migration_files = sorted(MIGRATIONS_DIR.glob("*.sql"))

    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS schema_migrations (
            version    TEXT PRIMARY KEY,
            applied_at TIMESTAMP DEFAULT (datetime('now'))
        )
        """
    )

    applied = {row[0] for row in conn.execute("SELECT version FROM schema_migrations")}

    # Baseline databases created before migration tracking existed: the old
    # runner re-applied everything on each connection, so existing tables imply
    # the pre-tracking migrations are all in place.
    if not applied:
        has_tables = conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='statements'"
        ).fetchone()
        if has_tables:
            conn.executemany(
                "INSERT OR IGNORE INTO schema_migrations (version) VALUES (?)",
                [(name,) for name in sorted(_PRE_TRACKING_MIGRATIONS)],
            )
            applied = set(_PRE_TRACKING_MIGRATIONS)
    conn.commit()

    vec_available = _has_vec(conn)

    for sql_path in migration_files:
        if sql_path.name in applied or (only is not None and sql_path.name not in only):
            continue
        try:
            # Explicit BEGIN: the sqlite3 module opens a transaction only before
            # INSERT/UPDATE/DELETE, so a leading ALTER or CREATE would commit on
            # its own and a failure further down would leave the file half applied.
            conn.execute("BEGIN")
            for stmt in _iter_statements(sql_path.read_text()):
                if "vec_items" in stmt and not vec_available:
                    continue
                conn.execute(stmt)
            conn.execute(
                "INSERT INTO schema_migrations (version) VALUES (?)", (sql_path.name,)
            )
            conn.commit()
        except Exception:
            conn.rollback()
            raise


def app_schema(applied: Collection[str]) -> tuple[set[str], list[str]]:
    """What the app itself puts into a ledger that has had the migrations `applied` and no
    others, read off an empty one: the names of its tables (the vector store's left out)
    and the SQL of its triggers and views."""
    with closing(get_connection(":memory:")) as empty:
        init_db(empty, only=set(applied))
        tables = {r[0] for r in empty.execute("SELECT name FROM sqlite_master WHERE type = 'table'")
                  if not r[0].startswith(("vec_items", "sqlite_"))}
        return tables, [r[0] for r in empty.execute(
            "SELECT sql FROM sqlite_master WHERE type IN ('view', 'trigger') ORDER BY type = 'trigger', rowid")]


def get_migrated_db(db_path: str | None = None) -> sqlite3.Connection:
    """Return a fully initialised, migration-applied connection.

    Named to distinguish it from api.deps.get_db, the per-request FastAPI
    dependency that yields an already-migrated connection without running
    migrations itself. Use this one from scripts and app startup.
    """
    conn = get_connection(db_path)
    init_db(conn)
    return conn
