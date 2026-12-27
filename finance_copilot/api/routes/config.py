"""Client-facing config: runtime, UI-toggleable flags the UI reads and writes."""
from __future__ import annotations

import sqlite3

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from finance_copilot.api.deps import get_db
from finance_copilot.config import settings
from finance_copilot.db.queries.app_settings import (
    get_confidence_threshold,
    get_dev_mode,
    get_llm_config,
    remove_llm_key,
    set_confidence_threshold,
    set_dev_mode,
    set_llm_config,
)
from finance_copilot.model_config import choice_problem, origin

router = APIRouter()

class ConfigPatch(BaseModel):
    dev_mode: bool | None = None
    confidence_threshold: float | None = Field(default=None, ge=0.0, le=1.0)


def _flags(conn: sqlite3.Connection) -> dict:
    return {
        "dev_mode": get_dev_mode(conn),
        "confidence_threshold": get_confidence_threshold(conn),
        # A model is configured, so a sorting run can ask it; with provider
        # "none" a run only applies rules and history.
        "ai_active": settings.llm_provider != "none",
    }


@router.get("")
def get_config(conn: sqlite3.Connection = Depends(get_db)):
    """Flags the frontend reads on startup. dev_mode gates the review-queue trace
    panel; confidence_threshold is the review bar the queue explains and the
    Settings page tunes (a runtime override of the config default); ai_active
    says whether a model is configured."""
    return _flags(conn)


@router.put("")
def update_config(body: ConfigPatch, conn: sqlite3.Connection = Depends(get_db)):
    """Persist runtime flags toggled from the Settings page. Only fields present
    in the request are changed."""
    if body.dev_mode is not None:
        set_dev_mode(conn, body.dev_mode)
    if body.confidence_threshold is not None:
        set_confidence_threshold(conn, body.confidence_threshold)
    conn.commit()
    return _flags(conn)


class LlmConfigPatch(BaseModel):
    llm_provider: str | None = None
    ollama_url: str | None = None
    ollama_model: str | None = None
    llm_base_url: str | None = None
    llm_model: str | None = None
    # Blank means "keep the stored key", unless the address moves to another host: the key
    # belongs to the address it was saved for. A real value replaces it. Never echoed back.
    llm_api_key: str | None = None
    embedding_provider: str | None = None
    local_embedding_model: str | None = None
    local_llm_model: str | None = None


@router.get("/llm")
def get_llm(conn: sqlite3.Connection = Depends(get_db)):
    """Effective BYOM/LLM config for the Settings › Model form. The API key is
    never returned - only a boolean `llm_api_key_set` indicating one is stored."""
    return get_llm_config(conn)


@router.put("/llm")
def update_llm(body: LlmConfigPatch, conn: sqlite3.Connection = Depends(get_db)):
    """Persist BYOM/LLM config and apply it to the live pipeline."""
    values = body.model_dump(exclude_none=True)
    if problem := choice_problem(values):
        raise HTTPException(status_code=422, detail=problem)
    # Surface whether this save moved the vector space, so the UI can offer the
    # re-embed job (provider switch = full re-embed; single vector space).
    from finance_copilot.config import current_embedding_model

    model_before = current_embedding_model()
    address = values.get("llm_base_url")
    if address is not None and origin(address) != origin(get_llm_config(conn)["llm_base_url"]):
        remove_llm_key(conn)  # a new key in `values` is stored below
    set_llm_config(conn, values)
    conn.commit()
    out = get_llm_config(conn)
    out["embedding_model_changed"] = current_embedding_model() != model_before
    return out


@router.post("/llm/test")
def test_llm(conn: sqlite3.Connection = Depends(get_db)):
    """Probe the currently-saved provider so the user can validate before relying on
    it. Tests the persisted config (save first), reusing the live settings the PUT
    applied."""
    from finance_copilot.db.queries.app_settings import apply_llm_config
    from finance_copilot.pipeline.llm import test_connection

    apply_llm_config(conn)  # ensure the singleton reflects what's stored
    return test_connection()
