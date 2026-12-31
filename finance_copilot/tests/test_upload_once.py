"""Copies of one upload take turns, and what is remembered stays small."""
from __future__ import annotations

import threading

from finance_copilot.api import upload_once
from finance_copilot.api.upload_once import UploadsOnce


def test_a_copy_waits_for_the_one_before_it():
    uploads = UploadsOnce()
    seen = []

    def copy():
        with uploads.turn("u1", "sha") as upload:
            seen.append(upload.answer)

    with uploads.turn("u1", "sha") as first:
        second = threading.Thread(target=copy)
        second.start()
        second.join(timeout=0.2)
        assert second.is_alive() and seen == []
        first.answer = {"id": "s1"}
    second.join(timeout=5)
    assert seen == [{"id": "s1"}]


def test_a_failed_copy_leaves_the_turn_to_the_next():
    uploads = UploadsOnce()
    try:
        with uploads.turn("u1", "sha"):
            raise ValueError("unreadable")
    except ValueError:
        pass
    with uploads.turn("u1", "sha") as upload:
        assert upload.answer is None


def test_only_the_latest_uploads_are_kept(monkeypatch):
    monkeypatch.setattr(upload_once, "_KEPT", 2)
    uploads = UploadsOnce()
    for name in ("a", "b", "c"):
        with uploads.turn(name, "sha") as upload:
            upload.answer = {"id": name}
    with uploads.turn("c", "sha") as kept, uploads.turn("a", "sha") as gone:
        assert (kept.answer, gone.answer) == ({"id": "c"}, None)
