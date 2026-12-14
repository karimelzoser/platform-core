"""Shared test fixtures: env builders for a fake-provider gateway."""

import json
from uuid import UUID

TENANT = UUID("cccccccc-cccc-cccc-cccc-cccccccccccc")
OTHER_TENANT = UUID("dddddddd-dddd-dddd-dddd-dddddddddddd")
TICKET_ID = "11111111-1111-1111-1111-111111111111"
TOKEN = "test-service-token-0123456789"
AUTH = {"Authorization": f"Bearer {TOKEN}"}


def fake_model(model_id: str = "fake-1", **overrides: object) -> dict:
    model = {
        "id": model_id,
        "provider": "fake",
        "provider_model": model_id,
        "capabilities": ["chat", "tool_proposals"],
        "input_price_per_1k_tokens": "1.00",
        "output_price_per_1k_tokens": "2.00",
        "max_tokens_cap": 2048,
        "temperature_cap": 0.9,
        "max_retries": 1,
    }
    model.update(overrides)
    return model


def make_env(**overrides: str) -> dict:
    env = {
        "APP_ENV": "test",
        "AI_GATEWAY_SERVICE_TOKEN": TOKEN,
        "AI_GATEWAY_TENANT_ALLOWLIST": str(TENANT),
        "AI_GATEWAY_ENABLE_FAKE_PROVIDER": "true",
        "AI_GATEWAY_MODELS_JSON": json.dumps([fake_model()]),
        "AI_GATEWAY_TENANT_BUDGETS_JSON": json.dumps(
            {str(TENANT): {"daily_cap": "5", "monthly_cap": "50"}}
        ),
    }
    env.update(overrides)
    return env
