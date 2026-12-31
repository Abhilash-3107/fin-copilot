"""One upload, one answer.

A browser sends a request again by itself when the connection it reused drops before
the answer arrives. The page then sees only the answer to the last copy, which for a
statement is "already added", though it is this very upload that added it. The page
gives each file it sends an id, so a second copy can be told from a file chosen again:
it waits for the first copy and gets the same answer.

Kept in memory: a copy follows within moments, and after a restart it is refused as a
duplicate, which is safe.
"""
from __future__ import annotations

import threading
from collections import OrderedDict
from collections.abc import Iterator
from contextlib import contextmanager

_KEPT = 100


class Upload:
    """One upload, shared by every copy of it. `answer` is set once it has landed."""

    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.answer: dict | None = None


class UploadsOnce:
    def __init__(self) -> None:
        self._guard = threading.Lock()
        self._uploads: OrderedDict[tuple[str, str], Upload] = OrderedDict()

    @contextmanager
    def turn(self, upload_id: str | None, file_sha256: str) -> Iterator[Upload]:
        """The upload, held by one copy at a time. The file is part of what it is known
        by, so an id used for two files can never answer for the wrong one."""
        if not upload_id:
            yield Upload()
            return
        key = (upload_id, file_sha256)
        with self._guard:
            upload = self._uploads.setdefault(key, Upload())
            self._uploads.move_to_end(key)
            while len(self._uploads) > _KEPT:
                self._uploads.popitem(last=False)
        with upload.lock:
            yield upload


uploads = UploadsOnce()
