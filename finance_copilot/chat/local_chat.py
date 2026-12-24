"""The chat's own copy of the built-in model.

Sorting's instance (local_llm) keeps a score for every token, about 1 MB a token, which a
chat's long window cannot afford. This one does not. llama.cpp maps the file, so the two
read the same weights from disk.
"""
from __future__ import annotations

import atexit
import json
import logging
import platform
import threading
import time
from collections.abc import Iterator

from finance_copilot import local_llm
from finance_copilot.chat import cancel
from finance_copilot.config import settings
from finance_copilot.pipeline.llm import LLMRequestRejected, LLMTimeout, LLMUnavailableError

logger = logging.getLogger(__name__)

_llama = None
_key: tuple | None = None  # the file and window the instance was loaded with
_lock = threading.Lock()  # one context, one generation at a time
_registered = False
_stop = threading.Event()  # set while the model is wanted gone
_UNLOAD_WAIT_S = 30.0
_STOPPED = "local model unavailable: it was unloaded"


def _close() -> None:
    global _llama, _key
    if _llama is not None:
        _llama.close()
    _llama = None
    _key = None


def unload() -> None:
    """Stop any reply and free the model. Also run before exit: ggml's Metal backend
    asserts if a model is still resident when it tears down."""
    _stop.set()
    if not _lock.acquire(timeout=_UNLOAD_WAIT_S):
        # Nobody is reading the reply. It frees the model when it is next read or closed.
        logger.warning("local chat model is still in use; left loaded for now")
        return
    try:
        _close()
        _stop.clear()
    finally:
        _lock.release()


def free_if_stale() -> None:
    """Free an instance the settings no longer name. One in use is left for next time."""
    if _llama is None or not _lock.acquire(blocking=False):
        return
    try:
        try:
            wanted = (str(local_llm.model_path()), settings.chat_num_ctx)
        except local_llm.LocalLLMError:
            wanted = None
        if _key is not None and (settings.llm_provider != "local" or (_key[0], _key[3]) != wanted):
            _close()
    finally:
        _lock.release()


def _model():
    """The instance for the model the settings name. Call with `_lock` held."""
    global _llama, _key, _registered
    if not local_llm.extra_installed():
        raise LLMUnavailableError(
            "local model unavailable: the local-llm extra isn't installed. Add it with: "
            + local_llm.status()["install_hint"]["uvx"])
    try:
        path = local_llm.model_path()
        found = path.stat()
    except FileNotFoundError:
        _close()
        raise LLMUnavailableError("local model unavailable: it isn't downloaded yet") from None
    except local_llm.LocalLLMError as e:
        raise LLMUnavailableError(f"local model unavailable: {e}") from e
    key = (str(path), found.st_size, found.st_mtime_ns, settings.chat_num_ctx)
    if _llama is None or _key != key:
        _close()
        from llama_cpp import Llama

        # As local_llm does: Metal on Apple Silicon, the CPU elsewhere.
        layers = -1 if (platform.system() == "Darwin" and platform.machine() == "arm64") else 0
        logger.info("loading local chat model %s", path)
        try:
            _llama = Llama(
                model_path=str(path), n_ctx=settings.chat_num_ctx, n_gpu_layers=layers, seed=42, verbose=False)
        except Exception as e:
            raise LLMUnavailableError(f"local model failed to load: {type(e).__name__}: {e}") from e
        _key = key
        if not _registered:
            atexit.register(unload)
            _registered = True
    return _llama


def _checked_grammar(llama, schema: dict):
    """The grammar for `schema`. llama-cpp-python does not say when llama.cpp cannot parse
    one: it generates without it. So it is parsed here first."""
    from llama_cpp import llama_cpp
    from llama_cpp.llama_grammar import LlamaGrammar

    # Made here: handed to llama-cpp as a response_format, a schema it cannot convert
    # would quietly become "any JSON".
    grammar = LlamaGrammar.from_json_schema(json.dumps(schema), verbose=False)
    sampler = llama_cpp.llama_sampler_init_grammar(
        llama._model.vocab, grammar._grammar.encode(), grammar._root.encode())
    if not sampler:
        raise LLMRequestRejected("local model failed: llama.cpp cannot use the grammar of these tools")
    llama_cpp.llama_sampler_free(sampler)
    return grammar


def _wait_for_the_model(deadline: float) -> None:
    while not _lock.acquire(timeout=max(0.0, min(0.2, deadline - time.monotonic()))):
        if cancel.stopped():
            raise LLMUnavailableError(_STOPPED)
        if time.monotonic() >= deadline:
            raise LLMTimeout("the local model is busy")


def _stop_between_batches(llama) -> list[int]:
    """llama-cpp reads a prompt in one call that cannot be interrupted, one decode a batch.
    For the length of one reply, a stopped turn ends before the next batch. llama counts a
    batch only once it is decoded, so the next reply finds its state as it is.

    The list returned gets the place the first batch starts at: the tokens before it were
    kept from the last reply and are not read again."""
    starts: list[int] = []
    ctx, stop = getattr(llama, "_ctx", None), cancel.current()
    if ctx is None:
        return starts
    decode = ctx.decode

    def watched(batch):
        if stop and stop.event.is_set():
            raise LLMUnavailableError(_STOPPED)
        if not starts and (places := getattr(getattr(batch, "batch", None), "pos", None)) is not None:
            starts.append(places[0])
        return decode(batch)

    ctx._fc_decode, ctx.decode = decode, watched
    return starts


def stream(
    messages: list[dict], schema: dict, *, max_tokens: int, deadline: float, usage: dict
) -> Iterator[str]:
    """The model's output, held to `schema`, piece by piece. `usage` is filled at the end,
    with "cut" set when `max_tokens` stopped it.

    The deadline is checked between tokens. A turn that is stopped (cancel.py) also ends
    between the batches its prompt is read in."""
    _wait_for_the_model(deadline)
    chunks = llama = None
    try:
        if _stop.is_set():
            raise LLMUnavailableError(_STOPPED)
        llama = _model()
        written = 0
        read = None  # what the context holds at the first piece: the prompt
        starts = _stop_between_batches(llama)
        try:
            grammar = _checked_grammar(llama, schema)
            chunks = llama.create_chat_completion(
                messages=messages, grammar=grammar, temperature=0, seed=42, max_tokens=max_tokens, stream=True)
            for chunk in chunks:
                if time.monotonic() >= deadline:
                    raise LLMTimeout("the local model did not finish in time")
                if _stop.is_set() or cancel.stopped():
                    raise LLMUnavailableError(_STOPPED)
                choice = chunk["choices"][0]
                if choice.get("finish_reason") == "length":
                    usage["cut"] = True
                if content := choice["delta"].get("content"):
                    if read is None:
                        read = llama.n_tokens
                    written += 1
                    yield content
        except (LLMRequestRejected, LLMUnavailableError):  # LLMTimeout is a rejection too
            raise
        except Exception as e:
            # llama-cpp raises plain errors, e.g. for a prompt over the context window.
            raise LLMRequestRejected(f"local model failed: {type(e).__name__}: {e}") from e
        # One token to a piece; the context holds the prompt and what was written.
        if read is None:  # nothing was written
            read = llama.n_tokens
        usage.update(prompt_tokens=read, completion_tokens=written,
                     cached_tokens=min(starts[0], read) if starts else None)
    finally:
        # llama-cpp's own generator first: it must not be open when the model is freed.
        if close := getattr(chunks, "close", None):
            close()
        if llama is not None and (ctx := getattr(llama, "_ctx", None)) is not None:
            if original := vars(ctx).pop("_fc_decode", None):
                ctx.decode = original
        if _stop.is_set():
            _close()
            _stop.clear()
        _lock.release()
