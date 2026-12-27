"""The model check from the app: started by the person, run on the invented ledger, stored."""
from __future__ import annotations

import threading
import time

import pytest
from fastapi.testclient import TestClient

from finance_copilot.chat import amounts, check
from finance_copilot.chat.cancel import current
from finance_copilot.chat.suite import PASS_MARK, SUITE_VERSION, RunResult, SuiteResult
from finance_copilot.chat.types import Reply, TextDelta
from finance_copilot.config import settings
from finance_copilot.db.connection import get_connection, init_db
from finance_copilot.main import app
from finance_copilot.pipeline.llm import LLMUnavailableError

KEY = "sk-never-stored-1234567890"


class Fake:
    provider = "openai"
    model = "m"
    context_tokens = None

    def __init__(self, *, hosted=False, wait=0.0, fails=None, meet=1):
        self.hosted, self.wait, self.fails = hosted, wait, fails
        self.systems: list[str] = []
        self.most_at_once = self._now = 0
        self._lock = threading.Lock()
        # Set once `meet` calls were in progress together: until then each waits for the others,
        # so a slow machine that starts them far apart still shows how many there can be.
        self._meet, self._met = meet, threading.Event()

    def complete(self, messages, tools, *, deadline):
        with self._lock:
            self._now += 1
            self.most_at_once = max(self.most_at_once, self._now)
            self.systems.append(messages[0].content)
            if self._now >= self._meet:
                self._met.set()
        try:
            self._met.wait(20)
            if self.fails:
                raise self.fails
            if self.wait:
                stopped = current().event.wait(self.wait) if current() else time.sleep(self.wait)
                if stopped:
                    raise LLMUnavailableError("the request was stopped")
            yield TextDelta("No idea.")
            yield Reply("No idea.")
        finally:
            with self._lock:
                self._now -= 1


@pytest.fixture
def client(monkeypatch):
    conn = get_connection()
    init_db(conn)
    conn.close()
    for key, value in (("llm_provider", "openai"), ("llm_base_url", "http://127.0.0.1:9/v1"), ("llm_model", "m"),
                       ("llm_api_key", KEY)):
        monkeypatch.setattr(settings, key, value)
    monkeypatch.setattr(check, "_failed", {})
    yield TestClient(app, base_url="http://localhost:8000", headers={"Origin": "http://localhost:8000"})
    check.stop()


def use(monkeypatch, fake):
    monkeypatch.setattr(check, "current_provider", lambda: fake)
    return fake


def status(client):
    return client.get("/api/chat/status").json()


def finished(client, seconds=60):
    deadline = time.monotonic() + seconds
    while (found := status(client))["state"] == "checking":
        assert time.monotonic() < deadline
        time.sleep(0.05)
    return found


def rows():
    conn = get_connection()
    try:
        return [dict(r) for r in conn.execute("SELECT * FROM chat_checks")]
    finally:
        conn.close()


def suite_of(right: int, serious: int = 0, error: str | None = None):
    def run_suite(provider, on_progress=None, **kwargs):
        result = SuiteResult(SUITE_VERSION, "openai", "m", False, False, "scored", 60, 180)
        for n in range(24):
            run = RunResult(1, "t", 1, f"question {n}", passed=n < right, answer="a", reason="" if n < right else "why",
                            hard_fail="bad" if n >= 24 - serious else None, error=error if n == 23 else None)
            result.runs.append(run)
        return result

    return run_suite


def test_the_pass_mark():
    assert PASS_MARK == 21


@pytest.mark.parametrize("right, serious, state", [(21, 0, "ready"), (20, 0, "not_passed"), (23, 1, "not_passed")])
def test_a_finished_check_is_stored(client, monkeypatch, right, serious, state):
    use(monkeypatch, Fake())
    monkeypatch.setattr(check, "run_suite", suite_of(right, serious))
    assert client.post("/api/chat/check").status_code == 202
    found = finished(client)
    assert found["state"] == state and found["progress"] is None
    stored = found["check"]
    assert (stored["right"], stored["total"], stored["needed"], stored["serious"]) == (right, 24, 21, serious)
    assert len(stored["missed"]) == 24 - right
    assert set(stored["missed"][0]) == {"question", "answer", "why", "serious"}
    assert sum(m["serious"] for m in stored["missed"]) == serious
    assert KEY not in str(rows())


def test_a_hosted_model_is_asked_four_at_a_time_with_amounts_hidden(client, monkeypatch):
    fake = use(monkeypatch, Fake(hosted=True, wait=0.3, meet=4))
    assert client.post("/api/chat/check").json()["state"] == "checking"
    found = finished(client)
    assert found["check"]["total"] == 24 and found["state"] == "not_passed" and found["hosted"]
    assert fake.most_at_once == 4
    assert all(amounts.PROMPT in s for s in fake.systems)


def test_a_model_on_this_computer_is_asked_one_at_a_time(client, monkeypatch):
    fake = use(monkeypatch, Fake())
    client.post("/api/chat/check")
    finished(client)
    assert fake.most_at_once == 1 and not any(amounts.PROMPT in s for s in fake.systems)
    # The invented ledger, whatever the app's own holds (here nothing).
    assert all("2026-01 to 2026-04" in s for s in fake.systems)


def test_a_check_is_stopped_and_the_earlier_result_stays(client, monkeypatch):
    use(monkeypatch, Fake())
    real = check.run_suite
    monkeypatch.setattr(check, "run_suite", suite_of(24))
    client.post("/api/chat/check")
    finished(client)
    monkeypatch.setattr(check, "run_suite", real)
    fake = use(monkeypatch, Fake(hosted=True, wait=30))
    assert client.post("/api/chat/check").status_code == 202
    assert status(client)["progress"] == {"done": 0, "total": 24}
    again = client.post("/api/chat/check")
    assert (again.status_code, again.json()["detail"]) == (409, "A check is already running.")
    stopped = client.delete("/api/chat/check").json()
    assert stopped["state"] == "ready" and stopped["check"]["right"] == 24
    time.sleep(0.5)
    assert fake._now == 0 and len(fake.systems) <= 8, "the calls under way were not closed"
    assert rows()[0]["right_count"] == 24


@pytest.mark.parametrize("run", ["a provider that is down", "one run unjudged"])
def test_a_check_the_provider_could_not_answer_keeps_the_earlier_result(client, monkeypatch, run):
    use(monkeypatch, Fake())
    real = check.run_suite
    monkeypatch.setattr(check, "run_suite", suite_of(24))
    client.post("/api/chat/check")
    finished(client)
    if run == "one run unjudged":
        monkeypatch.setattr(check, "run_suite", suite_of(20, error="LLMRequestRejected: rate-limited"))
    else:
        monkeypatch.setattr(check, "run_suite", real)
        use(monkeypatch, Fake(fails=LLMUnavailableError("can't reach the provider")))
    client.post("/api/chat/check")
    found = finished(client)
    assert found["state"] == "ready" and found["check"]["right"] == 24
    assert found["reason"].startswith("The check could not finish: ")
    assert rows()[0]["right_count"] == 24


def test_no_model_no_check(client, monkeypatch):
    monkeypatch.setattr(settings, "llm_provider", "none")
    assert client.post("/api/chat/check").status_code == 409
    assert rows() == []


def test_an_older_result_stays_out_of_date_until_the_model_passes_again(client, monkeypatch):
    """The screens keep Ask AI and past conversations in view for as long as it says so."""
    use(monkeypatch, Fake())
    monkeypatch.setattr(check, "run_suite", suite_of(24))
    client.post("/api/chat/check")
    assert finished(client)["outdated"] is False
    conn = get_connection()
    conn.execute("UPDATE chat_checks SET suite_version = ?", (SUITE_VERSION - 1,))
    conn.commit()
    conn.close()
    assert status(client)["outdated"] is True

    def held(provider, on_progress=None, **kwargs):
        kwargs["stop"].event.wait(30)
        return SuiteResult(SUITE_VERSION, "openai", "m", False, False, "scored", 60, 180)

    monkeypatch.setattr(check, "run_suite", held)
    running = client.post("/api/chat/check").json()
    assert (running["state"], running["outdated"]) == ("checking", True)
    stopped = client.delete("/api/chat/check").json()
    assert (stopped["state"], stopped["outdated"]) == ("not_checked", True)

    for run, state in ((suite_of(24, error="LLMUnavailableError: gone"), "not_checked"), (suite_of(3), "not_passed"),
                       (suite_of(24), "ready")):
        monkeypatch.setattr(check, "run_suite", run)
        client.post("/api/chat/check")
        found = finished(client)
        assert (found["state"], found["outdated"]) == (state, state != "ready")
