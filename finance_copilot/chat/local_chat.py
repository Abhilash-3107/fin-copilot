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
from finance_copilot.config import settings
from finance_copilot.pipeline.llm import LLMRequestRejected, LLMTimeout, LLMUnavailableError

logger = logging.getLogger(__name__)

_llama = None
_key: tuple | None = None  # the file and window the instance was loaded with
_lock = threading.Lock()  # one context, one generation at a time
_registered = False


def _close() -> None:
    global _llama, _key
    if _llama is not None:
        _llama.close()
    _llama = None
    _key = None


def unload() -> None:
    """Free the model now. Also run before exit: ggml's Metal backend asserts if a model
    is still resident when it tears down."""
    if not _lock.acquire(timeout=30):
        logger.warning("local chat model is still generating; left loaded")
        return
    try:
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


def stream(
    messages: list[dict], schema: dict, *, max_tokens: int, deadline: float, usage: dict
) -> Iterator[str]:
    """The model's output, held to `schema`, piece by piece. `usage` is filled at the end.

    The deadline is checked between tokens: reading the prompt cannot be interrupted."""
    if not _lock.acquire(timeout=max(0.0, deadline - time.monotonic())):
        raise LLMTimeout("the local model is busy")
    try:
        llama = _model()
        written = 0
        try:
            grammar = _checked_grammar(llama, schema)
            chunks = llama.create_chat_completion(
                messages=messages, grammar=grammar, temperature=0, seed=42, max_tokens=max_tokens, stream=True)
            for chunk in chunks:
                if time.monotonic() >= deadline:
                    raise LLMTimeout("the local model did not finish in time")
                if content := chunk["choices"][0]["delta"].get("content"):
                    written += 1
                    yield content
        except LLMRequestRejected:  # LLMTimeout is one too
            raise
        except Exception as e:
            # llama-cpp raises plain errors, e.g. for a prompt over the context window.
            raise LLMRequestRejected(f"local model failed: {type(e).__name__}: {e}") from e
        # One token to a piece; the context holds the prompt and what was written.
        usage.update(prompt_tokens=max(0, llama.n_tokens - written), completion_tokens=written)
    finally:
        _lock.release()
