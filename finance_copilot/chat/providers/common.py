"""What the adapters that talk over HTTP share: one streamed request, its retries, its
deadline, and the errors it ends in (the ones pipeline/llm.py raises)."""
from __future__ import annotations

import ipaddress
import json
import logging
import socket
import threading
import time
from collections.abc import Iterator
from urllib.parse import urlparse

import httpx

from finance_copilot.chat.types import ToolCall
from finance_copilot.config import settings
from finance_copilot.pipeline import llm

logger = logging.getLogger(__name__)


def is_loopback(url: str) -> bool:
    host = (urlparse(url).hostname or "").lower()
    if host == "localhost":
        return True
    try:
        address = ipaddress.ip_address(host)
    except ValueError:
        return False
    return address.is_loopback or address.is_unspecified


def arguments_of(raw: str) -> dict | str:
    """A tool call's arguments: the object they are, or the text when they are not one."""
    if not raw.strip():
        return {}
    try:
        value = json.loads(raw)
    except json.JSONDecodeError:
        return raw
    return value if isinstance(value, dict) else raw


def tool_call(number: int, name: str, arguments: dict | str, call_id: str | None = None) -> ToolCall:
    return ToolCall(call_id or f"call_{time.monotonic_ns()}_{number}", name, arguments)


def _refusal(response: httpx.Response, attempts: int) -> Exception:
    status, detail = response.status_code, llm._error_detail(response)
    if status in llm._REQUEST_REJECTED_STATUS:
        return llm.LLMRequestRejected(f"provider rejected this request (HTTP {status}{detail})")
    if status == 429:
        return llm.LLMRequestRejected(
            f"provider rate-limited this request after {attempts} attempt(s) (HTTP 429{detail})")
    return llm.LLMUnavailableError(f"provider refused the request (HTTP {status}{detail})")


def _shut(response: httpx.Response) -> None:
    """Wake a read that is waiting on this response. httpx has one read timeout for the
    whole body, so a stall late in an answer would otherwise run far past the deadline."""
    stream = response.extensions.get("network_stream")
    sock = stream.get_extra_info("socket") if stream else None
    if sock is not None:
        try:
            sock.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass


def stream_lines(
    url: str, payload: dict, headers: dict, *, deadline: float, log_prefix: str, learn: bool = False
) -> Iterator[str]:
    """POST and yield the response's lines.

    A busy or unreachable provider is asked again only while nothing of the answer has
    arrived. With `learn`, a 400 that names a setting this model refuses is answered by
    sending the request without it. Closing the iterator closes the connection."""
    attempts = 0
    received = False
    while True:
        left = deadline - time.monotonic()
        if left <= 0:
            raise llm.LLMTimeout("no answer within the time limit")
        attempts += 1
        timeout = httpx.Timeout(left, connect=min(llm._CONNECT_TIMEOUT_S, left))
        wait = None
        try:
            with httpx.stream("POST", url, json=payload, headers=headers, timeout=timeout) as response:
                if response.status_code >= 300:
                    response.read()
                    if learn and response.status_code == 400 and llm._learn_refused_setting(
                            url, payload, response, log_prefix):
                        attempts -= 1
                        continue
                    if response.status_code not in llm._RETRYABLE_STATUS or attempts >= settings.llm_max_attempts:
                        raise _refusal(response, attempts)
                    wait = llm._retry_after_s(response)
                else:
                    watch = threading.Timer(max(0.0, deadline - time.monotonic()), _shut, (response,))
                    watch.daemon = True
                    watch.start()
                    try:
                        for line in response.iter_lines():
                            if time.monotonic() >= deadline:
                                break
                            received = True
                            yield line
                    finally:
                        watch.cancel()
                    if time.monotonic() >= deadline:
                        raise llm.LLMTimeout("the answer did not finish within the time limit")
                    if received or attempts >= settings.llm_max_attempts:
                        return
        except (httpx.HTTPError, httpx.InvalidURL) as e:
            if isinstance(e, httpx.ReadTimeout) or time.monotonic() >= deadline:
                raise llm.LLMTimeout("no answer within the time limit") from e
            if received:
                raise llm.LLMUnavailableError(f"the answer was cut off: {type(e).__name__}") from e
            if not llm._is_transient(e) or attempts >= settings.llm_max_attempts:
                raise llm.LLMUnavailableError(f"can't reach the provider: {type(e).__name__}: {e}") from e
        if wait is None:
            wait = llm._backoff(_Attempt(attempts))
        if time.monotonic() + wait >= deadline:
            raise llm.LLMUnavailableError(f"the provider did not answer after {attempts} attempt(s)")
        logger.warning("%s | attempt %d failed, retrying in %.1fs", log_prefix, attempts, wait)
        time.sleep(wait)


class _Attempt:
    """What llm._backoff reads of a tenacity retry state."""

    def __init__(self, number: int):
        self.attempt_number = number


def decode_line(line: str) -> dict:
    try:
        value = json.loads(line)
    except json.JSONDecodeError:
        value = None
    if not isinstance(value, dict):
        raise llm.LLMUnavailableError("the provider answered with something that is not a chat reply")
    return value


def stream_error(chunk: dict) -> None:
    """Raise for an error object sent in place of a piece of the answer."""
    error = chunk.get("error")
    if error:
        message = error.get("message") if isinstance(error, dict) else error
        raise llm.LLMRequestRejected(f"provider stopped with an error: {str(message)[:200]}")
