"""What the adapters that talk over HTTP share: one streamed request, its retries, its
deadline, and the errors it ends in (the ones pipeline/llm.py raises)."""
from __future__ import annotations

import ipaddress
import json
import logging
import re
import socket
import threading
import time
from collections.abc import Callable, Iterator
from contextlib import nullcontext
from dataclasses import replace

import httpx

from finance_copilot.chat import cancel
from finance_copilot.chat.types import Reply, TextDelta, ToolCall, Usage
from finance_copilot.config import settings
from finance_copilot.pipeline import llm

logger = logging.getLogger(__name__)


# The last line of an answer the model did not finish.
CUT_OFF = "\n\nThe answer was cut off."


def is_loopback(url: str) -> bool:
    """Whether `url` is this computer, read by the parser that sends the request.

    pipeline/llm.py has its own, narrower list for the key check: one definition would
    mean editing sorting's module."""
    try:
        host = httpx.URL(url).host.lower()
    except (httpx.InvalidURL, UnicodeError):  # a name that is no name
        return False
    if host == "localhost":
        return True
    try:
        address = ipaddress.ip_address(host)
    except ValueError:
        return False
    return address.is_loopback or address.is_unspecified


def is_openai(url: str) -> bool:
    """Whether `url` is OpenAI's own host over https, its regional ones among them, read by
    the parser that sends the request."""
    try:
        found = httpx.URL(url)
        scheme, host, port = found.scheme, found.host, found.port
    except (httpx.InvalidURL, UnicodeError):
        return False
    return scheme == "https" and port is None and (host == "api.openai.com" or host.endswith(".api.openai.com"))


def is_cloud(model: str) -> bool:
    """Ollama runs a "cloud" model on its own servers, through the local one."""
    return model.casefold().endswith(("-cloud", ":cloud"))


def bearer(key: str) -> dict:
    """The headers that carry `key`. One that cannot be sent is refused here: httpx's own
    error would repeat it."""
    key = key.strip()
    if not key:
        return {}
    if not (key.isascii() and key.isprintable()):
        raise llm.LLMUnavailableError("The API key has characters that cannot be sent. Paste it again.")
    return {"Authorization": f"Bearer {key}"}


def _hide(text: str, key: str) -> str:
    # A short one is the stand-in a local server asks for ("ollama"), and its letters are
    # ordinary words.
    return text.replace(key, "[key]") if len(key) >= 8 else text


def sendable(value):
    """Without half characters ("\\ud800"), which no later request could carry."""
    return json.loads(json.dumps(value, ensure_ascii=False).encode("utf-8", "replace"))


# A model can write anything, and a tool takes nothing near these: a number of more digits
# is no number that can be held, and nesting deeper than this cannot be walked.
_DIGITS, _DEPTH = 300, 64
_STRING_OR_BRACKET = re.compile(r'"[^"\\]*(?:\\.[^"\\]*)*"?|[\[\]{}]')


def number(digits: str) -> int | float:
    """A whole number of a model's JSON: one too long to hold is read as infinity."""
    return int(digits) if len(digits) <= _DIGITS else float(digits)


def shallow(text: str) -> str:
    """`text`, JSON, with whatever is nested too deep written as Infinity, so that it can be
    read, and is then refused like any other number that is none."""
    if text.count("[") + text.count("{") <= _DEPTH:
        return text
    out, depth, kept_from = [], 0, 0
    for found in _STRING_OR_BRACKET.finditer(text):
        if found[0] in ("[", "{"):
            depth += 1
            if depth == _DEPTH + 1:
                out.append(text[kept_from:found.start()])
        elif found[0] in ("]", "}"):
            if depth == _DEPTH + 1:
                out.append("Infinity")
                kept_from = found.end()
            depth -= 1
    if depth <= _DEPTH:
        out.append(text[kept_from:])
    return "".join(out)


def loads(text: str):
    """json.loads for what a model or its provider wrote."""
    return json.loads(shallow(text), parse_int=number)


def carried(arguments: dict) -> dict | str:
    """A tool call's arguments as every later request can carry them: the object, or its
    text when it holds NaN or Infinity, which are no JSON. A call with text is refused as
    not complete."""
    try:
        json.dumps(arguments, allow_nan=False)
    except ValueError:
        return json.dumps(arguments, ensure_ascii=False)
    return arguments


def _mended(text: str) -> str:
    """`text` with the two halves of a character put together, and a half one replaced."""
    return text.encode("utf-16", "surrogatepass").decode("utf-16", "replace")


def whole(events: Iterator[TextDelta | Reply]) -> Iterator[TextDelta | Reply]:
    """A reply with no half characters, which nothing could store or send. A first half at
    the end of a piece waits for the next."""
    half = ""
    try:
        for event in events:
            if isinstance(event, TextDelta):
                text, half = half + event.text, ""
                if text and "\ud800" <= text[-1] <= "\udbff":
                    text, half = text[:-1], text[-1]
                if text:
                    yield TextDelta(_mended(text))
                continue
            if half:
                yield TextDelta(_mended(half))
                half = ""
            yield replace(event, text=_mended(event.text))
    finally:
        events.close()


def arguments_text(arguments: dict | str) -> str:
    """A tool call's arguments as they are sent back over OpenAI's APIs."""
    if isinstance(arguments, str):
        return arguments
    return json.dumps(arguments, ensure_ascii=False, separators=(",", ":"))


def arguments_of(raw: str) -> dict | str:
    """A tool call's arguments: the object they are, or the text when they are not one."""
    if not raw.strip():
        return {}
    try:
        value = loads(raw)
    except (ValueError, RecursionError):
        return raw
    return value if isinstance(value, dict) else raw


def tool_call(index: int, name: str, arguments: dict | str, call_id: str | None = None) -> ToolCall:
    arguments = sendable(arguments)
    if isinstance(arguments, dict):
        arguments = carried(arguments)
    return ToolCall(sendable(call_id or f"call_{time.monotonic_ns()}_{index}"), sendable(name), arguments)


def usage(prompt, completion, cached=None, reasoning=None) -> Usage:
    """What a provider counted. Anything that is no count, or a part larger than its whole,
    is unknown: no provider's mistake is shown as a number or costs the answer."""
    def count(value) -> int | None:
        return value if type(value) is int and value >= 0 else None

    def part(value, whole: int | None) -> int | None:
        value = count(value)
        return None if value is not None and whole is not None and value > whole else value

    prompt, completion = count(prompt), count(completion)
    return Usage(prompt, completion, part(cached, prompt), part(reasoning, completion))


def _error_detail(response: httpx.Response, key: str) -> str:
    """llm._error_detail, with the key taken out before the message is cut short."""
    try:
        body = response.json()
    except ValueError:
        return ""
    error = body.get("error") if isinstance(body, dict) else None
    if isinstance(error, dict):
        error = error.get("message")
    return f": {_hide(str(error), key)[:200]}" if error else ""


def _refusal(response: httpx.Response, attempts: int, key: str) -> Exception:
    status, detail = response.status_code, _error_detail(response, key)
    if status in llm._REQUEST_REJECTED_STATUS:
        return llm.LLMRequestRejected(f"provider rejected this request (HTTP {status}{detail})")
    if status == 429:
        return llm.LLMRequestRejected(
            f"provider rate-limited this request after {attempts} attempt(s) (HTTP 429{detail})")
    return llm.LLMUnavailableError(f"provider refused the request (HTTP {status}{detail})")


class _Watch:
    """One timer over a whole exchange. httpx's timeouts are for each read, so dripped
    headers or a dripped body would otherwise run far past the deadline: at the deadline
    the socket is shut, which wakes whatever is waiting on it. A turn that is stopped
    (cancel.py) shuts it the same way."""

    def __init__(self, deadline: float):
        self.expired = False
        self._socket: socket.socket | None = None
        self._timer = threading.Timer(max(0.0, deadline - time.monotonic()), self._expire)
        self._timer.daemon = True
        stop = cancel.current()
        self._hooked = stop.hook(self._expire) if stop else nullcontext()

    def __enter__(self) -> _Watch:
        self._timer.start()
        self._hooked.__enter__()
        return self

    def __exit__(self, *exc) -> None:
        self._hooked.__exit__(None, None, None)
        self._timer.cancel()

    def trace(self, event: str, info: dict) -> None:
        """httpx's "trace" extension: the way to the socket before there is a response."""
        if event.endswith(("connect_tcp.complete", "start_tls.complete")):
            self._socket = info["return_value"].get_extra_info("socket")
            if self.expired:
                self._shut()

    def _expire(self) -> None:
        self.expired = True
        self._shut()

    def _shut(self) -> None:
        if self._socket is not None:
            try:
                self._socket.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass


def _client(url: str) -> httpx.Client:
    # A proxy set in the environment must not get what was meant to stay on this computer.
    return httpx.Client(trust_env=not is_loopback(url))


def _timeout(left: float) -> httpx.Timeout:
    return httpx.Timeout(left, connect=min(llm._CONNECT_TIMEOUT_S, left))


def post_json(url: str, payload: dict, *, deadline: float) -> dict:
    """POST once and return the JSON object that comes back, inside `deadline`."""
    left = deadline - time.monotonic()
    if left <= 0:
        raise llm.LLMTimeout("no answer within the time limit")
    try:
        with _Watch(deadline) as watch, _client(url) as client:
            response = client.post(url, json=payload, timeout=_timeout(left), extensions={"trace": watch.trace})
        if watch.expired:
            raise llm.LLMTimeout("no answer within the time limit")
        response.raise_for_status()
        body = response.json()
        if not isinstance(body, dict):
            raise ValueError("not a JSON object")
    except (httpx.HTTPError, httpx.InvalidURL, ValueError) as e:
        if isinstance(e, httpx.ReadTimeout) or time.monotonic() >= deadline:
            raise llm.LLMTimeout("no answer within the time limit") from e
        raise llm.LLMUnavailableError(f"can't reach the provider: {type(e).__name__}: {e}") from e
    return body


def stream_lines(
    url: str, payload: dict, headers: dict, *, deadline: float, log_prefix: str,
    fix: Callable[[dict, httpx.Response], bool] | None = None,
) -> Iterator[str]:
    """POST and yield the response's lines.

    A busy or unreachable provider is asked again only while nothing of the answer has
    arrived. `fix` is given the payload and a 400's response, and answers True when it has
    changed the payload so that it is worth sending again. Closing the iterator closes the connection."""
    key = headers.get("Authorization", "").removeprefix("Bearer ")
    attempts = 0
    received = False
    while True:
        _not_stopped()
        left = deadline - time.monotonic()
        if left <= 0:
            raise llm.LLMTimeout("no answer within the time limit")
        attempts += 1
        wait = None
        try:
            with _Watch(deadline) as watch, _client(url) as client, client.stream(
                    "POST", url, json=payload, headers=headers, timeout=_timeout(left),
                    extensions={"trace": watch.trace}) as response:
                if response.status_code >= 300:
                    response.read()
                    if time.monotonic() >= deadline:
                        raise llm.LLMTimeout("no answer within the time limit")
                    if fix and response.status_code == 400 and fix(payload, response):
                        attempts -= 1
                        continue
                    if response.status_code not in llm._RETRYABLE_STATUS or attempts >= settings.llm_max_attempts:
                        raise _refusal(response, attempts, key)
                    wait = llm._retry_after_s(response)
                else:
                    for line in response.iter_lines():
                        if time.monotonic() >= deadline:
                            break
                        received = True
                        yield line
                    _not_stopped()
                    if time.monotonic() >= deadline:
                        raise llm.LLMTimeout("the answer did not finish within the time limit")
                    if received or attempts >= settings.llm_max_attempts:
                        return
        except (httpx.HTTPError, httpx.InvalidURL) as e:
            _not_stopped()
            if isinstance(e, httpx.ReadTimeout) or time.monotonic() >= deadline:
                raise llm.LLMTimeout("no answer within the time limit") from e
            if received:
                raise llm.LLMUnavailableError(f"the answer was cut off: {type(e).__name__}") from e
            if not llm._is_transient(e) or attempts >= settings.llm_max_attempts:
                raise llm.LLMUnavailableError(
                    f"can't reach the provider: {type(e).__name__}: {_hide(str(e), key)}") from e
        if wait is None:
            wait = llm._backoff(_Attempt(attempts))
        if time.monotonic() + wait >= deadline:
            raise llm.LLMUnavailableError(f"the provider did not answer after {attempts} attempt(s)")
        logger.warning("%s | attempt %d failed, retrying in %.1fs", log_prefix, attempts, wait)
        if stop := cancel.current():
            stop.event.wait(wait)
        else:
            time.sleep(wait)


def _not_stopped() -> None:
    if cancel.stopped():
        raise llm.LLMUnavailableError("the request was stopped")


class _Attempt:
    """What llm._backoff reads of a tenacity retry state."""

    def __init__(self, number: int):
        self.attempt_number = number


def decode_line(line: str) -> dict:
    try:
        value = loads(line)
    except (ValueError, RecursionError):
        value = None
    if not isinstance(value, dict):
        raise llm.LLMUnavailableError("the provider answered with something that is not a chat reply")
    return value


def stream_error(chunk: dict, headers: dict | None = None) -> None:
    """Raise for an error object sent in place of a piece of the answer."""
    error = chunk.get("error")
    if error:
        message = error.get("message") if isinstance(error, dict) else error
        key = (headers or {}).get("Authorization", "").removeprefix("Bearer ")
        raise llm.LLMRequestRejected(f"provider stopped with an error: {_hide(str(message), key)[:200]}")
