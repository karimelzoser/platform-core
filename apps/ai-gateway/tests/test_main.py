import json
import os

import pytest
from app.config import load_gateway_config
from app.gateway import GatewayService
from app.main import app, create_app, validate_gateway_configuration
from app.telemetry import InMemoryTelemetrySink
from fastapi.testclient import TestClient
from helpers import AUTH as HELPER_AUTH
from helpers import OTHER_TENANT, TENANT, TICKET_ID, make_env

client = TestClient(app)

TOKEN = os.environ["AI_GATEWAY_SERVICE_TOKEN"]
AUTH = {"Authorization": f"Bearer {TOKEN}"}
PAYLOAD = {
    "tenant_id": "cccccccc-cccc-cccc-cccc-cccccccccccc",
    "operator": "returns",
    "mode": "AUTONOMOUS",
    "risk": "HIGH",
    "language": "ar",
}


def test_high_risk_routes_to_human_escalation() -> None:
    response = client.post("/v1/routes", json=PAYLOAD, headers=AUTH)
    assert response.status_code == 200
    assert response.json()["requires_human"] is True


def test_health_stays_unauthenticated_for_container_healthchecks() -> None:
    assert client.get("/health").status_code == 200


def test_missing_service_token_is_rejected() -> None:
    assert client.post("/v1/routes", json=PAYLOAD).status_code == 401


def test_wrong_service_token_is_rejected() -> None:
    response = client.post(
        "/v1/routes",
        json=PAYLOAD,
        headers={"Authorization": "Bearer wrong-token-0123456789"},
    )
    assert response.status_code == 401


def test_non_bearer_scheme_is_rejected() -> None:
    response = client.post(
        "/v1/routes", json=PAYLOAD, headers={"Authorization": f"Basic {TOKEN}"}
    )
    assert response.status_code == 401


def test_arbitrary_tenant_id_is_rejected_even_with_auth() -> None:
    response = client.post(
        "/v1/routes", json={**PAYLOAD, "tenant_id": "tenant-a"}, headers=AUTH
    )
    assert response.status_code == 422


def test_production_without_token_refuses_to_boot(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("APP_ENV", "production")
    monkeypatch.delenv("AI_GATEWAY_SERVICE_TOKEN", raising=False)
    monkeypatch.setenv("AI_GATEWAY_ALLOW_UNAUTHENTICATED_DEV", "true")
    with pytest.raises(RuntimeError, match="AI_GATEWAY_SERVICE_TOKEN is required"):
        validate_gateway_configuration()


def test_production_with_short_token_refuses_to_boot(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("APP_ENV", "production")
    monkeypatch.setenv("AI_GATEWAY_SERVICE_TOKEN", "short")
    with pytest.raises(RuntimeError, match="at least"):
        validate_gateway_configuration()


def test_missing_app_env_refuses_to_boot(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("APP_ENV", raising=False)
    with pytest.raises(RuntimeError, match="APP_ENV must be set explicitly"):
        validate_gateway_configuration()


def test_dev_without_token_or_opt_out_refuses_to_boot(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("APP_ENV", "development")
    monkeypatch.delenv("AI_GATEWAY_SERVICE_TOKEN", raising=False)
    monkeypatch.delenv("AI_GATEWAY_ALLOW_UNAUTHENTICATED_DEV", raising=False)
    with pytest.raises(RuntimeError, match="explicitly opt out"):
        validate_gateway_configuration()


def test_explicit_dev_opt_out_allows_unauthenticated_requests(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("APP_ENV", "development")
    monkeypatch.delenv("AI_GATEWAY_SERVICE_TOKEN", raising=False)
    monkeypatch.setenv("AI_GATEWAY_ALLOW_UNAUTHENTICATED_DEV", "true")
    validate_gateway_configuration()
    assert client.post("/v1/routes", json=PAYLOAD).status_code == 200


def test_dev_opt_out_never_applies_in_production(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("APP_ENV", "production")
    monkeypatch.delenv("AI_GATEWAY_SERVICE_TOKEN", raising=False)
    monkeypatch.setenv("AI_GATEWAY_ALLOW_UNAUTHENTICATED_DEV", "true")
    assert client.post("/v1/routes", json=PAYLOAD).status_code == 503


# --- completion / models endpoints (injected fake-provider config) ---

COMPLETION = {
    "tenant_id": str(TENANT),
    "actor_id": "ai:tenant",
    "actor_type": "AI",
    "messages": [{"role": "user", "content": "hello"}],
    "max_tokens": 128,
}


def _fake_client() -> tuple[TestClient, InMemoryTelemetrySink]:
    sink = InMemoryTelemetrySink()
    service = GatewayService(load_gateway_config(make_env()), telemetry=sink)
    return TestClient(create_app(service=service)), sink


def test_models_endpoint_requires_auth_and_hides_secrets() -> None:
    fake_client, _ = _fake_client()
    assert fake_client.get("/v1/models").status_code == 401
    response = fake_client.get("/v1/models", headers=HELPER_AUTH)
    assert response.status_code == 200
    model = response.json()["models"][0]
    assert model["id"] == "fake-1"
    assert "base_url" not in model and "api_key_env" not in model


def test_completion_success_with_fake_provider() -> None:
    fake_client, sink = _fake_client()
    response = fake_client.post("/v1/completions", json=COMPLETION, headers=HELPER_AUTH)
    assert response.status_code == 200
    body = response.json()
    assert body["content"].startswith("[fake-provider]")
    assert body["usage"]["total_tokens"] > 0
    assert len(body["usage_records"]) == 3
    assert sink.records[-1].outcome == "success"


def test_completion_tool_proposal_is_proposal_only() -> None:
    fake_client, _ = _fake_client()
    payload = {
        **COMPLETION,
        "capability": "tool_proposals",
        "allowed_tools": [{"tool_id": "ticket.resolve", "version": 1}],
        "messages": [
            {
                "role": "user",
                "content": "tool: "
                + json.dumps({"tool": "ticket.resolve", "input": {"ticketId": TICKET_ID}}),
            }
        ],
    }
    response = fake_client.post("/v1/completions", json=payload, headers=HELPER_AUTH)
    assert response.status_code == 200
    proposal = response.json()["tool_proposals"][0]
    assert proposal["execution"] == "proposal_only"
    assert proposal["command_action"] == "tickets.record.resolve"


def test_completion_denials() -> None:
    fake_client, _ = _fake_client()
    cases = [
        ({**COMPLETION, "tenant_id": str(OTHER_TENANT)}, 403, "tenant_not_allowlisted"),
        ({**COMPLETION, "risk": "HIGH"}, 409, "high_risk_requires_approval"),
        ({**COMPLETION, "model_id": "nope"}, 422, "model_not_allowlisted"),
        ({**COMPLETION, "temperature": 1.5}, 422, "temperature_out_of_bounds"),
        ({**COMPLETION, "unexpected": True}, 422, None),
    ]
    for payload, status, detail in cases:
        response = fake_client.post("/v1/completions", json=payload, headers=HELPER_AUTH)
        assert response.status_code == status, payload
        if detail is not None:
            assert response.json()["detail"] == detail
    assert fake_client.post("/v1/completions", json=COMPLETION).status_code == 401
