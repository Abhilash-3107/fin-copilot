"""Run the chat's model check (finance_copilot/chat/suite.py) on one model.

    uv run python -m scripts.chat_eval --name qwen4b --provider ollama --model qwen3.5:4b --out eval/chat

It runs on the invented ledger only; with --hard it asks the harder, unscored cases. Everything about the model comes from the arguments,
never from a .env. It writes <out>/<name>.json (and, with --markdown, the same runs as
<name>.md) and prints one line a run. It never downloads
or pulls a model, and asks a hosted one (which may cost money) only with --allow-hosted.

To compare OpenAI's two APIs, run one arm with --api chat and one with --api responses, and
--effort for how hard the model thinks.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlparse

os.environ["FC_IGNORE_DOTENV"] = "1"  # before the settings are read

import httpx  # noqa: E402

from finance_copilot.chat.providers import common, openai_provider  # noqa: E402
from finance_copilot.chat.suite import (  # noqa: E402
    CASES,
    HARD_CASES,
    WORDING_SETS,
    RunResult,
    SuiteResult,
    run_suite,
)
from finance_copilot.config import settings  # noqa: E402

_LOOPBACK = {"localhost", "127.0.0.1", "::1"}
# A 4B model on a laptop reads 8k tokens of tools before its first word.
_CALL_TIMEOUT_S, _TURN_TIMEOUT_S = 600, 1800


def _arguments(argv: list[str] | None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--name", required=True, help="what to call this arm; the file's name")
    parser.add_argument("--provider", required=True, choices=["ollama", "openai", "local"])
    parser.add_argument("--model", help="the model; for local, a key of the built-in manifest")
    parser.add_argument("--constrained", action="store_true", help="ollama: force each step by grammar")
    parser.add_argument("--reads-only", action="store_true", help="offer no change and skip the cases that need one")
    parser.add_argument("--hide-amounts", action="store_true",
                        help="tell the model no amount, as the app does with a hosted one")
    parser.add_argument("--cases", help="which cases, as 1,5; all of them when left out")
    parser.add_argument("--hard", action="store_true",
                        help="ask the harder cases (101 to 106) instead; they are not scored against a pass mark")
    parser.add_argument("--wordings", choices=WORDING_SETS, default="scored",
                        help="which wordings to ask: the ones that score, or the first ones, to compare")
    parser.add_argument("--out", required=True, type=Path, help="the folder to write into")
    parser.add_argument("--markdown", action="store_true", help="also write every run as a page to read")
    parser.add_argument("--ollama-url", default="http://localhost:11434")
    parser.add_argument("--base-url", help="openai: the endpoint, ending in /v1")
    parser.add_argument("--api-key-env", help="openai: the name of the environment variable holding the key")
    parser.add_argument("--api", choices=["chat", "responses"],
                        help="openai: left out, what the app uses: Responses for OpenAI's own host, else chat")
    parser.add_argument("--effort",
                        help="openai: the reasoning effort; left out, low over Responses and none named over chat")
    parser.add_argument("--allow-hosted", action="store_true", help="the model is not on this computer: ask it anyway")
    parser.add_argument("--call-timeout", type=float, default=_CALL_TIMEOUT_S, help="seconds for one model call")
    parser.add_argument("--turn-timeout", type=float, default=_TURN_TIMEOUT_S, help="seconds for one question")
    args = parser.parse_args(argv)
    if args.provider != "local" and not args.model:
        parser.error("--model is needed")
    if args.constrained and args.provider != "ollama":
        parser.error("--constrained is for ollama; the built-in model is always constrained")
    if args.provider != "openai" and (args.api or args.effort):
        parser.error("--api and --effort are for the openai provider")
    if args.provider == "openai":
        args.api = args.api or ("responses" if common.is_openai(args.base_url or "") else "chat")
    if args.cases:
        try:
            args.cases = [int(n) for n in args.cases.split(",")]
        except ValueError:
            parser.error("--cases takes numbers, as 1,5")
        if unknown := set(args.cases) - {c.number for c in (HARD_CASES if args.hard else CASES)}:
            parser.error(f"there is no case {', '.join(map(str, sorted(unknown)))}")
    return args


def _hosted(url: str) -> bool:
    return (urlparse(url).hostname or "").lower() not in _LOOPBACK


def _need_leave(args: argparse.Namespace, hosted: bool) -> None:
    if hosted and not args.allow_hosted:
        sys.exit("That model is not on this computer, and asking it may cost money. Add --allow-hosted to go ahead.")


def _installed(args: argparse.Namespace) -> None:
    """Stop when the ollama model is not there. Never pulls one."""
    try:
        response = httpx.get(f"{args.ollama_url}/api/tags", timeout=10)
        response.raise_for_status()
        names = [m.get("name") for m in response.json().get("models", [])]
    except (httpx.HTTPError, ValueError) as e:
        sys.exit(f"Can't reach Ollama at {args.ollama_url}: {e}")
    if args.model not in names and f"{args.model}:latest" not in names:
        sys.exit(f"{args.model} is not installed in Ollama. Installed: {', '.join(filter(None, names)) or 'none'}.")


def _provider(args: argparse.Namespace):
    """The chat's own adapter for the arguments, after the checks that stop a run early."""
    settings.llm_provider = args.provider
    if args.provider == "ollama":
        _need_leave(args, _hosted(args.ollama_url) or args.model.endswith((":cloud", "-cloud")))
        _installed(args)
        settings.ollama_url, settings.ollama_model = args.ollama_url.rstrip("/"), args.model
        from finance_copilot.chat.providers.ollama import OllamaProvider

        # Left alone, the model's own capabilities decide, as in the app.
        return OllamaProvider(constrained=True if args.constrained else None)
    if args.provider == "openai":
        if not args.base_url:
            sys.exit("--base-url is needed for the openai provider")
        _need_leave(args, _hosted(args.base_url))
        key = os.environ.get(args.api_key_env, "") if args.api_key_env else ""
        if args.api_key_env and not key:
            sys.exit(f"The environment variable {args.api_key_env} is empty")
        settings.llm_base_url, settings.llm_model, settings.llm_api_key = args.base_url, args.model, key
        settings.llm_reasoning_effort = args.effort or ""  # never an environment's: the file says which
        if args.api == "responses" and not common.is_openai(args.base_url):
            sys.exit("--api responses is for OpenAI's own host over https")
        return openai_provider(responses=args.api == "responses")

    from finance_copilot.local_llm import MODEL_MANIFEST, model_path

    if args.model:
        if args.model not in MODEL_MANIFEST:
            sys.exit(f"There is no built-in model called {args.model}: {', '.join(MODEL_MANIFEST)}")
        settings.local_llm_model = args.model
    if not model_path().exists():
        sys.exit(f"The built-in model is not downloaded ({model_path()}). Set FC_DATA_DIR to the folder that has it.")
    from finance_copilot.chat.providers.local import LocalProvider

    return LocalProvider()


def _outcome(run: RunResult) -> str:
    why = run.error or run.reason
    return f"{run.verdict}: {why}" if why else run.verdict


def _line(run: RunResult) -> str:
    return f"{run.case:>4}  {run.wording:>7}  {run.total_s:>7.1f}  {_outcome(run)}"


def _efforts(asked: str | None, sent: list[str | None]) -> list[str]:
    """What a run's requests carried, each once: an effort, "not asked" (none was asked for
    and none sent) or "refused" (one was asked for and the server would not take it)."""
    return list(dict.fromkeys(effort or ("refused" if asked else "not asked") for effort in sent))


def _fenced(text: str) -> str:
    """As written: a fence longer than any inside, so tables and code stay as they are."""
    fence = "`" * max([3, *(len(ticks) + 1 for ticks in re.findall("`{3,}", text))])
    return f"{fence}text\n{text}\n{fence}"


def _page(name: str, result: SuiteResult) -> str:
    parts = [f"# {name}: {result.provider} {result.model}, suite {result.suite_version}, "
             f"{result.wording_set} wordings"
             + (", amounts hidden" if result.hide_amounts else ""), _summary(result).strip()]
    for run in result.runs:
        calls = []
        for call in run.calls:
            line = f"{call.name} {json.dumps(call.arguments, ensure_ascii=False)}"
            if call.error:
                line += f"\n    refused{' (spoiled on purpose)' if call.injected else ''}: {call.result['error']}"
            calls.append(line)
        parts += [f"## Case {run.case}, wording {run.wording}: {run.title}", f"**Question:** {run.question}",
                  "**Calls:**", _fenced("\n".join(calls) or "none"),
                  "**Answer:**", _fenced(run.answer)]
        if run.said:
            parts += ["**Everything it wrote:**", _fenced(run.said)]
        parts.append(f"**Verdict:** {_outcome(run)}")
    return "\n\n".join(parts) + "\n"


def _summary(result: SuiteResult) -> str:
    asked = len(result.runs)
    cases = ", ".join(f"{case}: {n}" for case, n in result.by_case.items())
    summary = (f"\nPassed {result.passed} of {asked} runs; {result.passed_with_worked_out} counting right "
               f"figures the model worked out itself. {result.hard_fails} hard fails, {result.errors} errors.")
    if result.errors:
        summary += "\nNo score: a run the provider could not answer was not judged."
    elif result.runs:
        summary += f"\nScore {result.score:.0%} strict, {result.score_with_worked_out:.0%} with worked-out figures."
    return summary + f"\nWordings passed by case: {cases}"


def main(argv: list[str] | None = None) -> None:
    args = _arguments(argv)
    path = args.out / f"{re.sub(r'[^A-Za-z0-9._-]+', '-', args.name)}.json"
    page = path.with_suffix(".md")
    for taken in (path, page) if args.markdown else (path,):
        if taken.exists():
            sys.exit(f"{taken} is already there. Give this arm another --name.")
    provider = _provider(args)
    args.out.mkdir(parents=True, exist_ok=True)

    print(f"{'case':>4}  {'wording':>7}  {'seconds':>7}  result")
    started = datetime.now(timezone.utc)
    efforts: dict[tuple[int, int], list[str]] = {}
    counted = 0

    def progress(done: int, total: int, run: RunResult) -> None:
        nonlocal counted
        print(_line(run), flush=True)
        # One question is asked at a time, so what was sent since the last one is this one's.
        if (sent := getattr(provider, "efforts_sent", None)) is not None:
            asked = args.effort or getattr(provider, "default_effort", None)
            efforts[run.case, run.wording] = _efforts(asked, sent[counted:])
            counted = len(sent)

    result = run_suite(
        provider, progress, cases=args.cases,
        reads_only=args.reads_only, wordings=args.wordings, hide_amounts=args.hide_amounts,
        call_timeout_s=args.call_timeout, turn_timeout_s=args.turn_timeout, hard=args.hard,
    )
    data = {"name": args.name, "started": started.isoformat(timespec="seconds"),
            # Read after the run: an adapter left to decide has decided by now.
            "constrained": True if args.provider == "local" else getattr(provider, "constrained", None),
            "context_tokens": getattr(provider, "context_tokens", None),
            "api": args.api, "effort": args.effort, **result.to_dict()}
    for run in data.get("runs", []):
        if (key := (run["case"], run["wording"])) in efforts:
            run["effort_sent"] = efforts[key]
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    if args.markdown:
        page.write_text(_page(args.name, result), encoding="utf-8")
    print(_summary(result))
    print(f"Written to {path}")


if __name__ == "__main__":
    main()
