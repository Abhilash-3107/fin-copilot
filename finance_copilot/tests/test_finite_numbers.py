"""Infinity and NaN are not amounts: no action takes one and no policy holds one."""
from __future__ import annotations

import pytest
from approval_helpers import payee_ledger
from fastapi.testclient import TestClient

from finance_copilot.actions import ActionError, actions, get_action
from finance_copilot.actions.registry import ActionInput, parse_input
from finance_copilot.config import settings
from finance_copilot.main import app

BAD = [float("inf"), float("-inf"), float("nan"), "inf", "nan", "Infinity", "1e999"]


def test_every_input_is_an_action_input():
    for found in actions():
        assert issubclass(found.input_model, ActionInput), found.name
        assert issubclass(found.agent_input_model, ActionInput), found.name


@pytest.mark.parametrize("value", BAD)
def test_no_action_takes_it(value):
    for name, data in (
        ("create_policy", {"max_amount": value, "category": "Shopping"}),
        ("update_policy", {"policy_id": "p", "max_amount": value}),
        ("search_payments", {"filter": {"amount": {"max": value}}}),
        ("search_payments", {"filter": {"amount": {"min": value}}}),
    ):
        with pytest.raises(ActionError) as refused:
            parse_input(get_action(name), data)
        assert refused.value.code == "invalid_input", name


@pytest.mark.parametrize("raw", ["1e999", '"inf"', "NaN", "Infinity"])
def test_the_policy_routes_refuse_it(tmp_path, monkeypatch, raw):
    monkeypatch.setattr(settings, "db_path", str(tmp_path / "finance.db"))
    monkeypatch.setattr(settings, "embedding_provider", "none")
    conn = payee_ledger(settings.db_path)
    client = TestClient(app, base_url="http://127.0.0.1:8000")
    body = f'{{"max_amount": {raw}, "category": "Shopping"}}'
    kind = {"Content-Type": "application/json"}
    for method, path in (("POST", "/api/policies"), ("POST", "/api/policies/preview"), ("PATCH", "/api/policies/p")):
        answer = client.request(method, path, content=body, headers=kind)
        assert answer.status_code == 422, (path, answer.text)
    assert conn.execute("SELECT COUNT(*) FROM review_policies").fetchone()[0] == 0
    conn.close()
