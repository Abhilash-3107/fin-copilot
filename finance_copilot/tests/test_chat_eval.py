"""The script that runs the check on a model: what it refuses, and what it writes."""
from __future__ import annotations

import json
import sys

import httpx
import pytest
from source_tree import NOT_A_CHECKOUT, source_root

from finance_copilot.chat import suite
from finance_copilot.config import settings

if source_root() is None:
    pytest.skip(NOT_A_CHECKOUT, allow_module_level=True)
sys.path.append(str(source_root()))

from scripts import chat_eval  # noqa: E402


@pytest.fixture(autouse=True)
def _settings(monkeypatch):
    # The script sets these from its arguments; put them back afterwards.
    for name in ("llm_provider", "ollama_url", "ollama_model", "llm_base_url", "llm_model", "llm_api_key",
                 "local_llm_model", "llm_reasoning_effort"):
        monkeypatch.setattr(settings, name, getattr(settings, name))


def refused(*argv) -> str:
    with pytest.raises(SystemExit) as stopped:
        chat_eval.main(list(argv))
    return str(stopped.value.code)


def tags(monkeypatch, *names):
    asked = []

    def get(url, **kwargs):
        asked.append(url)
        return httpx.Response(200, json={"models": [{"name": n} for n in names]}, request=httpx.Request("GET", url))

    monkeypatch.setattr(httpx, "get", get)
    monkeypatch.setattr(httpx, "post", lambda *a, **k: pytest.fail("nothing may be pulled or run"))
    return asked


def test_a_model_that_is_not_installed_stops_the_run(monkeypatch, tmp_path):
    asked = tags(monkeypatch, "qwen3.5:4b")
    message = refused("--name", "a", "--provider", "ollama", "--model", "qwen3.5:9b", "--out", str(tmp_path))
    assert "not installed" in message and "qwen3.5:9b" in message
    assert asked == ["http://localhost:11434/api/tags"]


def test_ollama_that_is_not_running_stops_the_run(monkeypatch, tmp_path):
    def get(url, **kwargs):
        raise httpx.ConnectError("refused")

    monkeypatch.setattr(httpx, "get", get)
    assert "Can't reach Ollama" in refused("--name", "a", "--provider", "ollama", "--model", "m", "--out", str(tmp_path))


@pytest.mark.parametrize("argv", [
    ("--provider", "openai", "--model", "m", "--base-url", "https://api.example.com/v1"),
    ("--provider", "ollama", "--model", "m:cloud"),
    ("--provider", "ollama", "--model", "m", "--ollama-url", "http://192.168.1.20:11434"),
])
def test_a_hosted_endpoint_needs_saying_so(monkeypatch, tmp_path, argv):
    tags(monkeypatch, "m", "m:cloud")
    assert "--allow-hosted" in refused("--name", "a", "--out", str(tmp_path), *argv)


def test_the_built_in_model_has_to_be_downloaded(tmp_path, monkeypatch):
    monkeypatch.setattr(settings, "data_dir", str(tmp_path))
    message = refused("--name", "a", "--provider", "local", "--out", str(tmp_path))
    assert "not downloaded" in message


def test_the_openai_provider_needs_an_address(tmp_path):
    assert "--base-url" in refused("--name", "a", "--provider", "openai", "--model", "m", "--out", str(tmp_path))


def test_it_writes_everything_and_prints_a_table(monkeypatch, tmp_path, capsys):
    tags(monkeypatch, "m:latest")
    asked = {}

    class Provider:
        provider, model, hosted, constrained = "ollama", "m", False, True

    def run_suite(provider, on_progress, **options):
        asked.update(options, provider=provider)
        run = suite.RunResult(1, "Spending", 1, "How much?", reason="gave no answer", total_s=2.5)
        result = suite.SuiteResult(1, "ollama", "m", False, True, "scored", 900, 3600, [run])
        on_progress(1, 1, run)
        return result

    monkeypatch.setattr(chat_eval, "_provider", lambda args: Provider())
    monkeypatch.setattr(chat_eval, "run_suite", run_suite)
    chat_eval.main(["--name", "arm a", "--provider", "ollama", "--model", "m", "--constrained", "--reads-only",
                    "--cases", "1,5", "--hide-amounts", "--out", str(tmp_path / "out")])
    assert asked["cases"] == [1, 5] and asked["reads_only"] and asked["hide_amounts"] and asked["wordings"] == "scored"
    assert (asked["call_timeout_s"], asked["turn_timeout_s"]) == (600, 1800)
    (written,) = (tmp_path / "out").iterdir()
    data = json.loads(written.read_text())
    assert written.name == "arm-a.json"
    assert data["name"] == "arm a" and data["constrained"] is True and data["runs"][0]["reason"] == "gave no answer"
    printed = capsys.readouterr().out
    assert "gave no answer" in printed and "0 of 1" in printed and "2.5" in printed


def test_an_arm_is_not_written_over(monkeypatch, tmp_path):
    tags(monkeypatch, "m")
    (tmp_path / "a.json").write_text("{}")
    assert "already" in refused("--name", "a", "--provider", "ollama", "--model", "m", "--out", str(tmp_path))


def test_it_writes_the_runs_for_reading(monkeypatch, tmp_path):
    tags(monkeypatch, "m")

    def run_suite(provider, on_progress, **options):
        call = suite.Call("get_overview", {"period": {"month": "2026-03"}}, {"rows": []})
        refused = suite.Call("search_payments", {"filter": 1}, {"error": "filter: not an object"}, error=True)
        run = suite.RunResult(1, "Spending", 2, "What did food cost?", reason="gave another figure",
                              answer="| Food | ```9``` |\nThat is all.", calls=[refused, call])
        return suite.SuiteResult(3, "ollama", "m", False, False, "scored", 900, 3600, [run])

    monkeypatch.setattr(chat_eval, "_provider", lambda args: object())
    monkeypatch.setattr(chat_eval, "run_suite", run_suite)
    chat_eval.main(["--name", "a", "--provider", "ollama", "--model", "m", "--markdown", "--out", str(tmp_path)])
    text = (tmp_path / "a.md").read_text()
    for part in ("Case 1, wording 2", "What did food cost?", 'get_overview {"period": {"month": "2026-03"}}',
                 'search_payments {"filter": 1}', "filter: not an object", "| Food | ```9``` |\nThat is all.",
                 "fail: gave another figure"):
        assert part in text, part
    assert json.loads((tmp_path / "a.json").read_text())["runs"][0]["verdict"] == "fail"


def asked_of(monkeypatch, tmp_path, sent: list, *argv) -> dict:
    """What the script would ask and what it writes, with no request made. `sent` is, for
    each run, the effort each of its requests carried."""
    used = {}

    def run_suite(provider, on_progress, **options):
        used["provider"] = type(provider).__name__
        used["effort"] = settings.llm_reasoning_effort
        runs = [suite.RunResult(1, "Spending", n, "How much?") for n in range(len(sent))]
        for n, run in enumerate(runs):
            provider.efforts_sent += sent[n]
            on_progress(n + 1, len(runs), run)
        return suite.SuiteResult(1, "openai", "m", True, False, "scored", 0, 0, runs)

    monkeypatch.setattr(chat_eval, "run_suite", run_suite)
    chat_eval.main(["--name", "a", "--provider", "openai", "--model", "m", "--allow-hosted", "--out", str(tmp_path),
                    "--base-url", "https://api.openai.com/v1", *argv])
    data = json.loads((tmp_path / "a.json").read_text())
    return {**used, "written": (data["api"], data["effort"]), "runs": [r["effort_sent"] for r in data["runs"]]}


@pytest.mark.parametrize("argv, expected", [
    ((), ("ResponsesProvider", "", ("responses", None))),  # what the app does
    (("--api", "chat"), ("OpenAIProvider", "", ("chat", None))),
    (("--api", "responses", "--effort", "low"), ("ResponsesProvider", "low", ("responses", "low"))),
])
def test_the_api_and_the_effort_are_arguments(monkeypatch, tmp_path, argv, expected):
    monkeypatch.setattr(settings, "llm_reasoning_effort", "high")  # an environment's, which is not used
    found = asked_of(monkeypatch, tmp_path, [], *argv)
    assert (found["provider"], found["effort"], found["written"]) == expected


@pytest.mark.parametrize("argv, sent, written", [
    (("--api", "chat"), [[None, None], ["none"]], [["not asked"], ["none"]]),
    ((), [["low"], [None]], [["low"], ["refused"]]),  # Responses asks for low by itself
    (("--effort", "low"), [["low"], [None, "low"], ["none", "none"], []],
     [["low"], ["refused", "low"], ["none"], []]),
])
def test_each_run_says_what_effort_it_was_asked_at(monkeypatch, tmp_path, argv, sent, written):
    assert asked_of(monkeypatch, tmp_path, sent, *argv)["runs"] == written


def test_another_server_is_scored_over_chat_completions(monkeypatch, tmp_path):
    seen = []

    def run_suite(provider, on_progress, **options):
        seen.append(type(provider).__name__)
        return suite.SuiteResult(1, "openai", "m", True, False, "scored", 0, 0, [])

    monkeypatch.setattr(chat_eval, "run_suite", run_suite)
    chat_eval.main(["--name", "a", "--provider", "openai", "--model", "m", "--allow-hosted", "--out", str(tmp_path),
                    "--base-url", "https://api.example.com/v1"])
    assert seen == ["OpenAIProvider"] and json.loads((tmp_path / "a.json").read_text())["api"] == "chat"


def test_responses_is_for_openais_own_host(tmp_path):
    message = refused("--name", "a", "--provider", "openai", "--model", "m", "--allow-hosted", "--out", str(tmp_path),
                      "--base-url", "https://api.example.com/v1", "--api", "responses")
    assert "OpenAI" in message


@pytest.mark.parametrize("argv", [("--api", "responses"), ("--effort", "low")])
def test_the_api_and_the_effort_are_for_the_openai_provider(tmp_path, argv, capsys):
    with pytest.raises(SystemExit):
        chat_eval.main(["--name", "a", "--provider", "ollama", "--model", "m", "--out", str(tmp_path), *argv])
    assert "openai" in capsys.readouterr().err
