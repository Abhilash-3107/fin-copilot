"""A restore cut off by a crash leaves copies of the ledger in the data folder. They go
at the next start, and nothing else does."""
from __future__ import annotations

from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from finance_copilot.changes.replacing import one_replacement_at_a_time
from finance_copilot.config import settings
from finance_copilot.db.restore_points import remove_left_uploads
from finance_copilot.main import app

LEFT = ["restore-upload-a1b_2.db", "restore-upload-a1b_2.db-wal", "restore-upload-a1b_2.db-shm",
        "restore-upload-zzzzzzzz.db-journal"]
KEPT = ["restore-upload-notes.txt", "restore-upload-old copy.db", "my-restore-upload-a.db", "statement.db",
        "restore-points/restore-upload-a.db"]


@pytest.fixture
def folder(tmp_path, monkeypatch):
    monkeypatch.setattr(settings, "db_path", str(tmp_path / "finance.db"))
    monkeypatch.setattr(settings, "embedding_provider", "none")
    for name in LEFT + KEPT:
        path = tmp_path / name
        path.parent.mkdir(exist_ok=True)
        path.write_bytes(b"x")
    return tmp_path


def there(folder: Path, names):
    return [n for n in names if (folder / n).exists()]


def test_the_next_start_removes_them(folder):
    with TestClient(app):
        assert there(folder, LEFT) == []
    assert there(folder, KEPT) == KEPT


def test_not_while_a_restore_runs(folder):
    with one_replacement_at_a_time():
        remove_left_uploads()
    assert there(folder, LEFT) == LEFT
